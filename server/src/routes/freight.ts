/**
 * Freight with forwarders on Quayly (services/freight/*). Workspaces with purchase orders (collab) only.
 *   /api/freight/...          buyers: enquiries, quotations, BL / AWB and freight invoices (orders.view / orders.manage)
 *   /api/admin/forwarders     Administration → Integrations → Freight forwarders (tenant.settings)
 *   /api/v1/inbound/quayly/:token  signed events from the forwarder's Quayly (no session; mounted in app.ts before the JSON parser)
 */
import { Router, type NextFunction, type Request, type Response } from 'express';
import { and, eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import { ApiError, inboundEvents } from '@integrata/api-kit';
import { ah, HttpError } from '../lib/http.js';
import { db, schema } from '../lib/db.js';
import { requireStaff, staffCtx } from '../auth/session.js';
import { hasFeature } from '../services/limits.js';
import { sendStoredFile } from '../integrations/storage/index.js';
import { acceptQuotation, cancelEnquiry, createEnquiry, enquiryDetail, enquiryDraft, listEnquiries } from '../services/freight/enquiries.js';
import { createForwarder, deleteForwarder, forwarderForToken, forwarderOptions, listForwarders, newInboundSecret, updateForwarder } from '../services/freight/forwarders.js';
import { applyForwarderEvent } from '../services/freight/inbound.js';
import { readinessFor } from '../services/freight/readiness.js';

const collabOnly = (req: Request, _res: Response, next: NextFunction) => (hasFeature(staffCtx(req).tenant, 'collab') ? next() : next(new HttpError(404, 'Not found')));
const actor = (req: Request) => { const s = staffCtx(req); return { id: s.user.id, name: s.user.name, email: s.user.email }; };

/* ---------------- buyers ---------------- */
export const freightRouter = Router();
freightRouter.use(requireStaff('orders.view'), collabOnly);
const manage = requireStaff('orders.manage');

freightRouter.get('/enquiries', ah(async (req, res) => {
  res.json({ rows: await listEnquiries(staffCtx(req).tenant, { status: req.query.status ? String(req.query.status) : undefined, poId: req.query.poId ? String(req.query.poId) : undefined }) });
}));
/** The form's starting values for the chosen orders, and the forwarders to choose from. */
freightRouter.get('/enquiries/draft', manage, ah(async (req, res) => {
  const t = staffCtx(req).tenant;
  const ids = String(req.query.poIds ?? '').split(',').filter(Boolean).slice(0, 50);
  if (!ids.length) throw new HttpError(400, 'Choose at least one purchase order');
  res.json({ draft: await enquiryDraft(t, ids), forwarders: await forwarderOptions(t) });
}));
freightRouter.post('/enquiries', manage, ah(async (req, res) => { res.status(201).json({ enquiry: await createEnquiry(staffCtx(req).tenant, actor(req), req.body) }); }));
freightRouter.get('/enquiries/:id', ah(async (req, res) => { res.json(await enquiryDetail(staffCtx(req).tenant, req.params.id)); }));
freightRouter.post('/enquiries/:id/cancel', manage, ah(async (req, res) => {
  const { reason } = z.object({ reason: z.string().trim().min(3, 'Say why').max(500) }).parse(req.body);
  res.json({ enquiry: await cancelEnquiry(staffCtx(req).tenant, actor(req), req.params.id, reason) });
}));
freightRouter.post('/quotations/:id/accept', manage, ah(async (req, res) => {
  const b = z.object({ option: z.number().int().min(0), note: z.string().trim().max(1000).optional() }).parse(req.body);
  res.json(await acceptQuotation(staffCtx(req).tenant, actor(req), req.params.id, b.option, b.note || null));
}));

/** For an order's page: the supplier's readiness notices, enquiries, BL / AWB and freight invoices. */
freightRouter.get('/orders/:poId', ah(async (req, res) => {
  const t = staffCtx(req).tenant;
  const po = await db.query.purchaseOrders.findFirst({ where: and(eq(schema.purchaseOrders.tenantId, t.id), eq(schema.purchaseOrders.id, req.params.poId)), columns: { id: true } });
  if (!po) throw new HttpError(404, 'Purchase order not found');
  const onOrder = (col: typeof schema.transportDocuments.poIds | typeof schema.freightInvoices.poIds) => sql`${col} @> ${JSON.stringify([po.id])}::jsonb`;
  const [readiness, enquiries, docs, invoices, forwarders] = await Promise.all([
    readinessFor(po.id), listEnquiries(t, { poId: po.id }),
    db.select().from(schema.transportDocuments).where(and(eq(schema.transportDocuments.tenantId, t.id), onOrder(schema.transportDocuments.poIds))),
    db.select().from(schema.freightInvoices).where(and(eq(schema.freightInvoices.tenantId, t.id), onOrder(schema.freightInvoices.poIds))),
    forwarderOptions(t),
  ]);
  const strip = <T extends { file: unknown }>(x: T) => ({ ...x, file: x.file ? { fileName: (x.file as { fileName: string }).fileName } : null });
  res.json({ readiness, enquiries, transportDocuments: docs.map(strip), freightInvoices: invoices.map(strip), forwarders });
}));

/** Files that came from a forwarder: quotation PDFs, BL / AWB, freight invoices. */
const FILE_TABLES = { quotation: schema.freightQuotations, transport: schema.transportDocuments, invoice: schema.freightInvoices } as const;
freightRouter.get('/files/:kind/:id', ah(async (req, res) => {
  const table = FILE_TABLES[req.params.kind as keyof typeof FILE_TABLES];
  if (!table) throw new HttpError(404, 'Not found');
  const [row] = await db.select({ file: table.file }).from(table).where(and(eq(table.tenantId, staffCtx(req).tenant.id), eq(table.id, req.params.id)));
  if (!row?.file) throw new HttpError(404, 'Not found');
  await sendStoredFile(res, row.file);
}));

/* ---------------- Administration ---------------- */
export const forwardersAdminRouter = Router();
forwardersAdminRouter.use(requireStaff('tenant.settings'), collabOnly);
const Secret = z.string().trim().min(24, 'A signing secret needs at least 24 characters').max(200);
const NewForwarder = z.object({ name: z.string().trim().min(2).max(80), url: z.string().trim().url().max(500), secret: Secret, partyId: z.string().optional().nullable() });

forwardersAdminRouter.get('/', ah(async (req, res) => {
  const t = staffCtx(req).tenant;
  const { partyOptions } = await import('../services/contracts/parties.js');
  res.json({ forwarders: await listForwarders(t), parties: await partyOptions(t, 'SUPPLIER') });
}));
forwardersAdminRouter.post('/', ah(async (req, res) => { const s = staffCtx(req); res.status(201).json(await createForwarder(s.tenant, s.user, NewForwarder.parse(req.body))); }));
forwardersAdminRouter.patch('/:id', ah(async (req, res) => {
  const s = staffCtx(req);
  res.json(await updateForwarder(s.tenant, s.user, req.params.id, NewForwarder.omit({ secret: true }).extend({ active: z.boolean() }).partial().parse(req.body)));
}));
forwardersAdminRouter.post('/:id/secret', ah(async (req, res) => { const s = staffCtx(req); res.json(await newInboundSecret(s.tenant, s.user, req.params.id)); }));
forwardersAdminRouter.delete('/:id', ah(async (req, res) => { const s = staffCtx(req); await deleteForwarder(s.tenant, s.user, req.params.id); res.json({ ok: true }); }));

/* ---------------- inbound from Quayly ---------------- */
export const freightInbound = inboundEvents({
  findLink: async (token) => {
    const l = await forwarderForToken(token);
    if (!l) return null;
    if (l.tenant.status !== 'ACTIVE') throw new ApiError(403, 'This workspace is not active');
    if (!hasFeature(l.tenant, 'collab')) throw new ApiError(404, 'Unknown address', 'NO_LINK');
    return l;
  },
  apply: (l, env, delivery) => applyForwarderEvent(l.tenant, l.forwarder, env, delivery),
});
