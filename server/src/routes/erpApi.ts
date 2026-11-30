/**
 * Public API for ERPs and middleware (/api/v1). Authenticate with a workspace API key:
 *   Authorization: Bearer vg_…
 *
 *   POST /api/v1/purchase-orders           create or update POs — canonical JSON, or Oracle EBS shape with ?format=oracle
 *   GET  /api/v1/purchase-orders/:poNumber acceptance status of a PO and its lines
 *   GET  /api/v1/acknowledgements?since=   lines accepted since a time (for ERPs that poll instead of receiving webhooks)
 *   POST /api/v1/receipts                  goods receipts (matched to the supplier's shipment notices)
 *   GET  /api/v1/shipments?since=          shipment notices created or cancelled since a time
 *   GET  /api/v1/invoices?since=&status=   supplier invoices (default: approved) decided since a time
 *   PUT  /api/v1/invoices/:id              record the ERP's invoice id / due date
 *   POST /api/v1/payments                  payments (remittances) with the invoices they settle
 */
import { Router, type NextFunction, type Request, type Response } from 'express';
import { z } from 'zod';
import { and, asc, desc, eq, gt, inArray, isNull, or } from 'drizzle-orm';
import { db, schema } from '../lib/db.js';
import { ah, HttpError } from '../lib/http.js';
import { bearerAuth, idempotency } from '@integrata/api-kit';
import { idempotencyStore } from '../services/apiIdempotency.js';
import { hasFeature } from '../services/limits.js';
import { importPurchaseOrders } from '../services/orders/importer.js';
import { oracleList, oracleToCanonical } from '../services/orders/oracle.js';
import type { Tenant } from '../db/schema.js';
import { recordReceipts } from '../services/collab/shipments.js';
import { recordPayments } from '../services/collab/invoices.js';

const { apiKeys, tenants, purchaseOrders, poLines, shipments, shipmentLines, supplierInvoices, supplierInvoiceLines, vendors } = schema;
const listOf = (body: unknown, key: string) => (Array.isArray(body) ? body : Array.isArray((body as any)?.[key]) ? (body as any)[key] : body && typeof body === 'object' ? [body] : []);
const dateStr = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const amount = z.coerce.number().min(0).max(1e13);

/* Inputs of the public API — checked by the routes and described in /api/v1/openapi.json (one definition each). */
export const SinceQuery = z.object({ since: z.string().datetime({ offset: true }) });
export const InvoicesQuery = SinceQuery.extend({ status: z.enum(['SUBMITTED', 'EXCEPTION', 'APPROVED', 'REJECTED', 'PARTLY_PAID', 'PAID']).default('APPROVED') });
export const Receipt = z.object({
  erpId: z.string().trim().min(1).max(100), poNumber: z.string().trim().max(100).optional(), poErpId: z.string().trim().max(100).optional(),
  lineErpId: z.string().trim().max(100).optional().nullable(), lineNo: z.coerce.number().int().optional().nullable(),
  receiptNumber: z.string().trim().min(1).max(100), receiptDate: dateStr.optional().nullable(), quantity: amount, shipmentNumber: z.string().trim().max(40).optional().nullable(),
});
export const InvoiceUpdate = z.object({ erpInvoiceId: z.string().trim().min(1).max(100).optional(), dueDate: dateStr.optional() });
export const codesBody = (kinds: readonly string[]) => z.object({ kind: z.enum(kinds as [string, ...string[]]), full: z.boolean().default(false),
  codes: z.array(z.object({ code: z.string().trim().min(1).max(120), name: z.string().trim().max(200).default(''), parent: z.string().trim().max(120).optional().nullable(), enabled: z.boolean().default(true) })).max(20000) });
export const Payment = z.object({
  erpId: z.string().trim().min(1).max(100), supplierCode: z.string().trim().min(1).max(100), reference: z.string().trim().min(1).max(100), paymentDate: dateStr,
  method: z.string().trim().max(40).optional().nullable(), currency: z.string().trim().length(3), amount, withheld: amount.optional().nullable(), notes: z.string().max(500).optional().nullable(),
  invoices: z.array(z.object({ invoiceNumber: z.string().trim().min(1).max(40), amount, withheld: amount.optional().nullable() })).min(1).max(500),
});

export const erpApiRouter = Router();

declare global { namespace Express { interface Request { apiTenant?: Tenant; apiKeyName?: string } } }

// Workspace API key (Authorization: Bearer vg_…), checked by the API kit; the workspace must be active and have a product that uses this API.
erpApiRouter.use(bearerAuth({
  prefix: 'vg',
  lookup: async (hash) => {
    const key = await db.query.apiKeys.findFirst({ where: and(eq(apiKeys.keyHash, hash), isNull(apiKeys.revokedAt)) });
    if (!key) return null;
    const t = await db.query.tenants.findFirst({ where: eq(tenants.id, key.tenantId) });
    if (!t || t.status !== 'ACTIVE') throw new HttpError(403, 'This workspace is not active');
    // Purchase orders (collab) and the Invoices add-on both use this API; order endpoints check collab below.
    const { invoicesOn } = await import('../services/invoices/config.js');
    if (!hasFeature(t, 'collab') && !invoicesOn(t)) throw new HttpError(403, 'Supplier collaboration isn’t included in this workspace’s plan', undefined, 'PLAN_LIMIT');
    if (!key.lastUsedAt || Date.now() - key.lastUsedAt.getTime() > 60_000) await db.update(apiKeys).set({ lastUsedAt: new Date() }).where(eq(apiKeys.id, key.id));
    return { tenant: t, name: key.name };
  },
  attach: (req, p) => { req.apiTenant = p.tenant; req.apiKeyName = p.name; },
}));
// Writes with an Idempotency-Key header: the same key within 24 hours gets the first answer again (per workspace).
erpApiRouter.use(idempotency({ store: idempotencyStore, scope: (req) => req.apiTenant!.id }));

/** Order endpoints need purchase orders in the plan (invoice results, code lists and payments work with the Invoices add-on alone). */
erpApiRouter.use(['/purchase-orders', '/acknowledgements', '/receipts', '/shipments'], (req: Request, _res: Response, next: NextFunction) => {
  if (!hasFeature(req.apiTenant!, 'collab')) return next(new HttpError(403, 'Supplier collaboration isn’t included in this workspace’s plan', undefined, 'PLAN_LIMIT'));
  next();
});
erpApiRouter.get('/invoices', (req: Request, _res: Response, next: NextFunction) => {
  if (!hasFeature(req.apiTenant!, 'collab')) return next(new HttpError(403, 'Supplier collaboration isn’t included in this workspace’s plan', undefined, 'PLAN_LIMIT'));
  next();
});

erpApiRouter.post('/purchase-orders', ah(async (req, res) => {
  const t = req.apiTenant!;
  const body = req.body as unknown;
  const oracle = req.query.format === 'oracle' || (body && typeof body === 'object' && (body as any).format === 'oracle');
  let items: unknown[];
  if (oracle) items = oracleList((body as any)?.purchaseOrders ?? body).map((r) => { try { return oracleToCanonical(r); } catch { return r; } });
  else items = Array.isArray(body) ? body : Array.isArray((body as any)?.purchaseOrders) ? (body as any).purchaseOrders : body && typeof body === 'object' ? [body] : [];
  if (!items.length) throw new HttpError(400, 'Send one purchase order, an array, or { "purchaseOrders": [ … ] }');
  if (items.length > 500) throw new HttpError(413, 'Send at most 500 purchase orders per request');
  const r = await importPurchaseOrders(t, items, oracle ? 'oracle' : 'api', `API (${req.apiKeyName})`);
  res.status(r.failed && !(r.created + r.updated + r.unchanged) ? 422 : 200).json({ importId: r.importId, created: r.created, updated: r.updated, unchanged: r.unchanged, failed: r.failed, unmappedSuppliers: r.unmapped, errors: r.errors });
}));

erpApiRouter.get('/purchase-orders/:poNumber', ah(async (req, res) => {
  const t = req.apiTenant!;
  const po = await db.query.purchaseOrders.findFirst({ where: and(eq(purchaseOrders.tenantId, t.id), eq(purchaseOrders.poNumber, req.params.poNumber)), orderBy: desc(purchaseOrders.revision) });
  if (!po) throw new HttpError(404, 'No purchase order with that number');
  const lines = await db.select().from(poLines).where(eq(poLines.poId, po.id)).orderBy(asc(poLines.lineNo));
  res.json({ erpId: po.erpId, poNumber: po.poNumber, revision: po.revision, status: po.status, acceptance: po.acceptance, acceptedAt: po.acceptedAt, acceptDueAt: po.acceptDueAt,
    lines: lines.map((l) => ({ erpId: l.erpId, lineNo: l.lineNo, acceptance: l.acceptance, acceptedAt: l.acceptedAt, acceptedBy: l.acceptedBy, note: l.acceptNote })) });
}));

erpApiRouter.get('/acknowledgements', ah(async (req, res) => {
  const t = req.apiTenant!;
  const { since } = SinceQuery.parse(req.query);
  const lines = await db.select({ l: poLines, po: purchaseOrders }).from(poLines).innerJoin(purchaseOrders, eq(purchaseOrders.id, poLines.poId))
    .where(and(eq(poLines.tenantId, t.id), inArray(poLines.acceptance, ['ACCEPTED', 'AUTO_ACCEPTED']), gt(poLines.acceptedAt, new Date(since)))).orderBy(asc(poLines.acceptedAt)).limit(2000);
  res.json(lines.map(({ l, po }) => ({ poErpId: po.erpId, poNumber: po.poNumber, revision: po.revision, lineErpId: l.erpId, lineNo: l.lineNo, acceptance: l.acceptance, acceptedAt: l.acceptedAt, acceptedBy: l.acceptedBy, note: l.acceptNote })));
}));



erpApiRouter.post('/receipts', ah(async (req, res) => {
  const items = z.array(Receipt).min(1, 'Send one receipt, an array, or { "receipts": [ … ] }').max(2000).parse(listOf(req.body, 'receipts'));
  const r = await recordReceipts(req.apiTenant!, items);
  res.status(r.errors.length && !r.recorded ? 422 : 200).json(r);
}));

erpApiRouter.get('/shipments', ah(async (req, res) => {
  const t = req.apiTenant!;
  const { since } = SinceQuery.parse(req.query);
  const rows = await db.select({ s: shipments, po: purchaseOrders }).from(shipments).innerJoin(purchaseOrders, eq(purchaseOrders.id, shipments.poId))
    .where(and(eq(shipments.tenantId, t.id), or(gt(shipments.createdAt, new Date(since)), gt(shipments.cancelledAt, new Date(since))))).orderBy(asc(shipments.createdAt)).limit(1000);
  const lines = rows.length ? await db.select({ sl: shipmentLines, l: poLines }).from(shipmentLines).innerJoin(poLines, eq(poLines.id, shipmentLines.lineId)).where(inArray(shipmentLines.shipmentId, rows.map((r) => r.s.id))) : [];
  res.json(rows.map(({ s, po }) => ({ number: s.number, supplierRef: s.supplierRef, status: s.status, shipDate: s.shipDate, expectedDate: s.expectedDate, carrier: s.carrier, trackingNo: s.trackingNo, vehicleNo: s.vehicleNo, ewayBill: s.ewayBill, packages: s.packages,
    createdAt: s.createdAt, cancelledAt: s.cancelledAt, cancelReason: s.cancelReason, poErpId: po.erpId, poNumber: po.poNumber, supplierCode: po.supplierCode,
    lines: lines.filter((x) => x.sl.shipmentId === s.id).map(({ sl, l }) => ({ poLineErpId: l.erpId, lineNo: l.lineNo, itemCode: l.itemCode, quantity: Number(sl.quantity), receivedQty: Number(sl.receivedQty), batchNo: sl.batchNo })) })));
}));

erpApiRouter.get('/invoices', ah(async (req, res) => {
  const t = req.apiTenant!;
  const q = InvoicesQuery.parse(req.query);
  const since = new Date(q.since);
  // Portal (PO) invoices; Invoices add-on invoices reach the ERP as messages (services/invoices/erp.ts).
  const rows = await db.select({ i: supplierInvoices, po: purchaseOrders, vendorCode: vendors.code }).from(supplierInvoices).innerJoin(purchaseOrders, eq(purchaseOrders.id, supplierInvoices.poId)).innerJoin(vendors, eq(vendors.id, supplierInvoices.vendorId))
    .where(and(eq(supplierInvoices.tenantId, t.id), eq(supplierInvoices.status, q.status), ['SUBMITTED', 'EXCEPTION'].includes(q.status) ? gt(supplierInvoices.createdAt, since) : gt(supplierInvoices.decidedAt, since))).orderBy(asc(supplierInvoices.createdAt)).limit(1000);
  const lines = rows.length ? await db.select({ il: supplierInvoiceLines, l: poLines }).from(supplierInvoiceLines).innerJoin(poLines, eq(poLines.id, supplierInvoiceLines.lineId)).where(inArray(supplierInvoiceLines.invoiceId, rows.map((r) => r.i.id))) : [];
  res.json(rows.map(({ i, po, vendorCode }) => ({ id: i.id, invoiceNumber: i.invoiceNumber, invoiceDate: i.invoiceDate, dueDate: i.dueDate, status: i.status, currency: i.currency, subtotal: Number(i.subtotal), taxAmount: Number(i.taxAmount), total: Number(i.total), paidAmount: Number(i.paidAmount),
    irn: i.einvoice?.irn ?? null, erpInvoiceId: i.erpInvoiceId, decidedAt: i.decidedAt, poErpId: po.erpId, poNumber: po.poNumber, supplierCode: po.supplierCode, vendorCode,
    lines: lines.filter((x) => x.il.invoiceId === i.id).map(({ il, l }) => ({ poLineErpId: l.erpId, lineNo: l.lineNo, quantity: Number(il.quantity), unitPrice: Number(il.unitPrice), amount: Number(il.amount), taxRate: il.taxRate === null ? null : Number(il.taxRate), taxAmount: Number(il.taxAmount) })) })));
}));

erpApiRouter.put('/invoices/:id', ah(async (req, res) => {
  const t = req.apiTenant!;
  const b = InvoiceUpdate.refine((x) => x.erpInvoiceId || x.dueDate, 'Send erpInvoiceId and/or dueDate').parse(req.body);
  const [row] = await db.update(supplierInvoices).set(b).where(and(eq(supplierInvoices.tenantId, t.id), eq(supplierInvoices.id, req.params.id))).returning();
  if (!row) throw new HttpError(404, 'No invoice with that id');
  res.json({ id: row.id, erpInvoiceId: row.erpInvoiceId, dueDate: row.dueDate });
}));

/** Oracle import results for invoices sent from VendorGate (Invoices add-on): imported (with the ERP invoice id and holds) or rejected (with reasons). */
erpApiRouter.post('/invoices/results', ah(async (req, res) => {
  const { recordErpResults, resultInput } = await import('../services/invoices/erp.js');
  const items = z.array(resultInput).min(1, 'Send one result, an array, or { "results": [ … ] }').max(500).parse(listOf(req.body, 'results'));
  res.json(await recordErpResults(req.apiTenant!, items));
}));

/** Code lists for coding invoices, pushed by the ERP (instead of the nightly Oracle pull). `full` closes codes of that list that weren't sent. */
erpApiRouter.post('/invoice-codes', ah(async (req, res) => {
  const { CODE_KIND_KEYS, upsertCodes } = await import('../services/invoices/codes.js');
  const { invoicesOn } = await import('../services/invoices/config.js');
  if (!invoicesOn(req.apiTenant!)) throw new HttpError(404, 'Invoices isn’t switched on for this workspace');
  const b = codesBody(CODE_KIND_KEYS).parse(req.body);
  res.json(await upsertCodes(req.apiTenant!, b.kind as never, b.codes, 'ERP', { full: b.full }));
}));

erpApiRouter.post('/payments', ah(async (req, res) => {
  const items = z.array(Payment).min(1, 'Send one payment, an array, or { "payments": [ … ] }').max(500).parse(listOf(req.body, 'payments'));
  const r = await recordPayments(req.apiTenant!, items);
  res.status(r.failed && !(r.created + r.unchanged) ? 422 : 200).json(r);
}));
