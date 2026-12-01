/**
 * Freight enquiries (FE-YYYY-0001): a buyer asks one forwarder for freight rates for one or more purchase orders — usually
 * bought FOB / FCA / EXW. The form starts from the orders and the supplier's latest readiness notice. The enquiry goes only
 * to that forwarder's Quayly (freight_enquiry.requested); its quotations come back (inbound.ts) and the buyer accepts one
 * option (freight_quotation.accepted), which opens the job at the forwarder. REQUESTED → QUOTED → ACCEPTED, or CANCELLED.
 */
import { and, desc, eq, inArray } from 'drizzle-orm';
import { z } from 'zod';
import { FREIGHT_MODES, FreightEnquiryData, FreightQuotationAcceptedData } from '@integrata/api-kit';
import { db, schema } from '../../lib/db.js';
import { HttpError } from '../../lib/http.js';
import { audit } from '../../lib/audit.js';
import { nextYearlyNumber } from '../../lib/numbering.js';
import type { FreightEnquiry, Tenant } from '../../db/schema.js';
import { publishEvent } from '../webhooks.js';
import { getForwarder } from './forwarders.js';

const { freightEnquiries: E, freightQuotations: Q, purchaseOrders: PO, poLines, sites, readinessNotices: R, vendors } = schema;
export interface Actor { id: string; name: string; email?: string | null }

const text = (max: number) => z.string().trim().max(max);
const dateStr = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use a date like 2027-01-05');
const place = z.object({ name: text(200).min(1), port: text(60).optional().nullable(), city: text(100).optional().nullable(), country: text(60).optional().nullable() });

export const enquiryInput = z.object({
  forwarderId: z.string().min(1, 'Choose the forwarder'),
  poIds: z.array(z.string()).min(1, 'Choose at least one purchase order').max(50),
  mode: z.enum(FREIGHT_MODES).nullable().optional(),
  incoterms: text(60).optional().nullable(),
  origin: place, destination: place,
  readyDate: dateStr.optional().nullable(), deliverBy: dateStr.optional().nullable(),
  quoteBy: z.string().datetime({ offset: true }).optional().nullable(),
  cargo: z.object({
    commodity: text(300).optional().nullable(), hsCode: text(20).optional().nullable(),
    packages: z.coerce.number().int().min(0).max(100000).optional().nullable(), packageType: text(40).optional().nullable(),
    grossWeightKg: z.coerce.number().min(0).max(1e7).optional().nullable(), volumeCbm: z.coerce.number().min(0).max(1e6).optional().nullable(),
    containers: z.array(z.object({ type: text(20).min(2), count: z.coerce.number().int().min(1).max(999) })).max(20).default([]),
    dangerousGoods: z.boolean().default(false),
  }),
  notes: text(2000).optional().nullable(),
});
export type EnquiryInput = z.infer<typeof enquiryInput>;

async function ordersOf(t: Tenant, ids: string[]) {
  const rows = await db.select().from(PO).where(and(eq(PO.tenantId, t.id), inArray(PO.id, ids)));
  if (rows.length !== new Set(ids).size) throw new HttpError(404, 'A purchase order was not found');
  return rows;
}

/** The form's starting values for these orders: route from the readiness notice and delivery sites, cargo, dates. */
export async function enquiryDraft(t: Tenant, poIds: string[]) {
  const pos = await ordersOf(t, poIds);
  const lines = await db.select({ l: poLines, siteName: sites.name }).from(poLines).leftJoin(sites, eq(sites.id, poLines.siteId)).where(inArray(poLines.poId, pos.map((p) => p.id)));
  const ready = (await db.select().from(R).where(and(inArray(R.poId, pos.map((p) => p.id)), eq(R.status, 'SUBMITTED'))).orderBy(desc(R.createdAt)))[0] ?? null;
  const vendor = pos[0].vendorId ? await db.query.vendors.findFirst({ where: eq(vendors.id, pos[0].vendorId), columns: { name: true } }) : undefined;
  const needBy = lines.map((x) => x.l.needByDate).filter(Boolean).sort()[0] ?? null;
  const site = lines.find((x) => x.siteName)?.siteName ?? null;
  const goods = lines.filter((x) => x.l.lineType === 'GOODS');
  return {
    poIds: pos.map((p) => p.id), poNumbers: pos.map((p) => p.poNumber), incoterms: pos[0].incoterms ?? null, mode: null,
    origin: { name: ready?.pickup?.name ?? vendor?.name ?? '', city: ready?.pickup?.city ?? null, country: ready?.pickup?.country ?? null, port: null },
    destination: { name: site ?? '', city: null, country: t.country ?? null, port: null },
    readyDate: ready?.readyDate ?? null, deliverBy: needBy,
    cargo: {
      commodity: goods.map((x) => x.l.description).filter(Boolean).slice(0, 5).join('; ').slice(0, 300) || null,
      hsCode: goods.find((x) => x.l.hsn)?.l.hsn ?? null,
      packages: ready?.packages ?? null, packageType: ready?.packageType ?? null,
      grossWeightKg: ready?.grossWeightKg == null ? null : Number(ready.grossWeightKg), volumeCbm: ready?.volumeCbm == null ? null : Number(ready.volumeCbm),
      containers: [], dangerousGoods: ready?.dangerousGoods ?? false,
    },
    readiness: ready ? { number: ready.number, readyDate: ready.readyDate } : null,
  };
}

/** The shared contract's data for an enquiry. */
export async function enquiryData(e: FreightEnquiry) {
  const pos = e.poIds.length ? await db.select({ poErpId: PO.erpId, poNumber: PO.poNumber }).from(PO).where(inArray(PO.id, e.poIds)) : [];
  return FreightEnquiryData.parse({ freightEnquiry: {
    id: e.id, number: e.number, status: e.status === 'CANCELLED' ? 'CANCELLED' : 'REQUESTED', purchaseOrders: pos, mode: e.mode, incoterms: e.incoterms,
    origin: { name: e.origin.name, port: e.origin.port ?? null, city: e.origin.city ?? null, country: e.origin.country ?? null },
    destination: { name: e.destination.name, port: e.destination.port ?? null, city: e.destination.city ?? null, country: e.destination.country ?? null },
    readyDate: e.readyDate, deliverBy: e.deliverBy, quoteBy: e.quoteBy ? e.quoteBy.toISOString() : null,
    cargo: { ...e.cargo, hsCode: e.cargo.hsCode ?? null, packageType: e.cargo.packageType ?? null },
    notes: e.notes, requestedBy: { name: e.requestedByName, email: e.requestedByEmail }, cancelReason: e.cancelReason,
  } });
}

async function sendToForwarder(t: Tenant, e: FreightEnquiry, event: 'freight_enquiry.requested' | 'freight_enquiry.cancelled' | 'freight_quotation.accepted', data: unknown) {
  const f = await getForwarder(t, e.forwarderId);
  if (!f.active) throw new HttpError(409, `${f.name} is switched off in Administration → Integrations → Freight forwarders`);
  await publishEvent(t.id, event, data, { endpointId: f.endpointId });
}

export async function createEnquiry(t: Tenant, actor: Actor, raw: unknown) {
  const input = enquiryInput.parse(raw);
  const f = await getForwarder(t, input.forwarderId);
  if (!f.active) throw new HttpError(409, `${f.name} is switched off`);
  const pos = await ordersOf(t, input.poIds);
  if (pos.some((p) => p.status !== 'OPEN')) throw new HttpError(409, 'Only open purchase orders can be shipped');
  const c = input.cargo;
  if (input.mode === 'FCL' && !c.containers.length) throw new HttpError(400, 'Add the containers for a full-container (FCL) shipment');
  const e = await db.transaction(async (tx) => {
    const number = await nextYearlyNumber(tx, { table: E, tenantCol: E.tenantId, numberCol: E.number }, t.id, 'FE');
    const [row] = await tx.insert(E).values({
      tenantId: t.id, number, forwarderId: f.id, poIds: pos.map((p) => p.id), mode: input.mode ?? null, incoterms: input.incoterms || null,
      origin: { name: input.origin.name, port: input.origin.port || null, city: input.origin.city || null, country: input.origin.country || null },
      destination: { name: input.destination.name, port: input.destination.port || null, city: input.destination.city || null, country: input.destination.country || null },
      readyDate: input.readyDate || null, deliverBy: input.deliverBy || null, quoteBy: input.quoteBy ? new Date(input.quoteBy) : null,
      cargo: { commodity: c.commodity || null, hsCode: c.hsCode || null, packages: c.packages ?? null, packageType: c.packageType || null, grossWeightKg: c.grossWeightKg ?? null, volumeCbm: c.volumeCbm ?? null, containers: input.mode === 'FCL' || !input.mode ? c.containers : [], dangerousGoods: c.dangerousGoods },
      notes: input.notes || null, requestedById: actor.id, requestedByName: actor.name, requestedByEmail: actor.email ?? null,
    }).returning();
    return row;
  });
  await sendToForwarder(t, e, 'freight_enquiry.requested', await enquiryData(e));
  await audit({ tenantId: t.id, actor: actor.name, action: 'FREIGHT_ENQUIRY_SENT', detail: { number: e.number, forwarder: f.name, orders: pos.map((p) => p.poNumber) } });
  return e;
}

export async function cancelEnquiry(t: Tenant, actor: Actor, id: string, reason: string) {
  const e = await getEnquiry(t, id);
  if (!['REQUESTED', 'QUOTED'].includes(e.status)) throw new HttpError(409, e.status === 'ACCEPTED' ? 'A quotation was accepted — ask the forwarder to cancel the job' : 'This enquiry is already cancelled');
  const [row] = await db.update(E).set({ status: 'CANCELLED', cancelReason: reason, updatedAt: new Date() }).where(eq(E.id, e.id)).returning();
  await db.update(Q).set({ status: 'NOT_CHOSEN' }).where(and(eq(Q.enquiryId, e.id), eq(Q.status, 'RECEIVED')));
  await sendToForwarder(t, row, 'freight_enquiry.cancelled', await enquiryData(row));
  await audit({ tenantId: t.id, actor: actor.name, action: 'FREIGHT_ENQUIRY_CANCELLED', detail: { number: e.number, reason } });
  return row;
}

/** The buyer accepts one option of a quotation: the forwarder opens the job. Other quotations for the enquiry are not chosen. */
export async function acceptQuotation(t: Tenant, actor: Actor, quotationId: string, option: number, note: string | null) {
  const q = await db.query.freightQuotations.findFirst({ where: and(eq(Q.tenantId, t.id), eq(Q.id, quotationId)) });
  if (!q) throw new HttpError(404, 'Quotation not found');
  const e = await getEnquiry(t, q.enquiryId);
  if (e.status !== 'QUOTED' || q.status !== 'RECEIVED') throw new HttpError(409, e.status === 'ACCEPTED' ? 'A quotation was already accepted for this enquiry' : 'This quotation can no longer be accepted');
  if (!q.options.some((o) => o.index === option)) throw new HttpError(400, 'Choose one of the quotation’s options');
  if (q.validUntil && q.validUntil < new Date().toISOString().slice(0, 10)) throw new HttpError(409, `This quotation was valid until ${q.validUntil}. Ask the forwarder for a new one.`);
  await db.transaction(async (tx) => {
    await tx.update(Q).set({ status: 'ACCEPTED', acceptedOption: option, acceptedByName: actor.name, acceptedAt: new Date() }).where(eq(Q.id, q.id));
    await tx.update(Q).set({ status: 'NOT_CHOSEN' }).where(and(eq(Q.enquiryId, e.id), eq(Q.status, 'RECEIVED')));
    await tx.update(E).set({ status: 'ACCEPTED', updatedAt: new Date() }).where(eq(E.id, e.id));
  });
  await sendToForwarder(t, e, 'freight_quotation.accepted', FreightQuotationAcceptedData.parse({ freightQuotation: { enquiryId: e.id, number: q.number, option, acceptedBy: { name: actor.name, email: actor.email ?? null }, note } }));
  await audit({ tenantId: t.id, actor: actor.name, action: 'FREIGHT_QUOTATION_ACCEPTED', detail: { enquiry: e.number, quotation: q.number, option } });
  return enquiryDetail(t, e.id);
}

export async function getEnquiry(t: Tenant, id: string) {
  const e = await db.query.freightEnquiries.findFirst({ where: and(eq(E.tenantId, t.id), eq(E.id, id)) });
  if (!e) throw new HttpError(404, 'Freight enquiry not found');
  return e;
}

/** An enquiry with its orders, forwarder, quotations, BL / AWB and freight invoices. */
export async function enquiryDetail(t: Tenant, id: string) {
  const e = await getEnquiry(t, id);
  const [f, pos, quotations, docs, invoices] = await Promise.all([
    db.query.forwarderLinks.findFirst({ where: eq(schema.forwarderLinks.id, e.forwarderId), columns: { id: true, name: true, active: true } }),
    e.poIds.length ? db.select({ id: PO.id, poNumber: PO.poNumber, incoterms: PO.incoterms }).from(PO).where(inArray(PO.id, e.poIds)) : [],
    db.select().from(Q).where(eq(Q.enquiryId, e.id)).orderBy(desc(Q.receivedAt)),
    db.select().from(schema.transportDocuments).where(eq(schema.transportDocuments.enquiryId, e.id)),
    db.select().from(schema.freightInvoices).where(eq(schema.freightInvoices.enquiryId, e.id)),
  ]);
  const strip = <T extends { file: unknown }>(x: T) => ({ ...x, file: x.file ? { fileName: (x.file as { fileName: string }).fileName } : null });
  return { enquiry: e, forwarder: f ?? null, orders: pos, quotations: quotations.map(strip), transportDocuments: docs.map(strip), freightInvoices: invoices.map(strip) };
}

/** The list, newest first; `poId` narrows to one order's enquiries. */
export async function listEnquiries(t: Tenant, o: { status?: string; poId?: string } = {}) {
  const rows = await db.select({ e: E, forwarder: schema.forwarderLinks.name }).from(E).innerJoin(schema.forwarderLinks, eq(schema.forwarderLinks.id, E.forwarderId))
    .where(and(eq(E.tenantId, t.id), o.status ? eq(E.status, o.status) : undefined)).orderBy(desc(E.createdAt)).limit(500);
  const list = o.poId ? rows.filter((r) => r.e.poIds.includes(o.poId!)) : rows;
  const pos = new Map((list.length ? await db.select({ id: PO.id, poNumber: PO.poNumber }).from(PO).where(inArray(PO.id, [...new Set(list.flatMap((r) => r.e.poIds))])) : []).map((p) => [p.id, p.poNumber]));
  return list.map(({ e, forwarder }) => ({ id: e.id, number: e.number, status: e.status, forwarder, mode: e.mode, origin: e.origin.name, destination: e.destination.name, readyDate: e.readyDate,
    orders: e.poIds.map((id) => pos.get(id)).filter(Boolean), createdAt: e.createdAt, requestedBy: e.requestedByName }));
}
