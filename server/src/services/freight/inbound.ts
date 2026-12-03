/**
 * Events from a forwarder's Quayly at /api/v1/inbound/quayly/<token> (routes/freightInbound.ts; the API kit checks the
 * signature, envelope and contract). Each delivery is applied once (forwarder_deliveries).
 *   freight_quotation.sent     → the quotation on its enquiry (an earlier open one is superseded); the buyer is emailed
 *   transport_document.issued  → BL / AWB on the purchase orders and their shipment notices; the buyer is emailed
 *   freight_invoice.issued     → kept, and filed into Invoices as a draft for AP (Invoices add-on, forwarder's party)
 */
import { and, desc, eq, inArray, ne } from 'drizzle-orm';
import type { EventEnvelope, FileData, FreightInvoiceData, FreightQuotationData, TransportDocumentData } from '@integrata/api-kit';
import { db, schema } from '../../lib/db.js';
import { audit } from '../../lib/audit.js';
import { env } from '../../lib/env.js';
import { logger } from '../../lib/logger.js';
import { sendMail } from '../../lib/mailer.js';
import type { ForwarderLink, Tenant } from '../../db/schema.js';
import { storeUpload } from '../../integrations/storage/index.js';

const { forwarderDeliveries: D, freightEnquiries: E, freightQuotations: Q, transportDocuments: TD, freightInvoices: FI, purchaseOrders: PO, shipments } = schema;
type Stored = Awaited<ReturnType<typeof storeUpload>>;
const fileOf = (s: Stored) => ({ fileName: s.fileName, mimeType: s.mimeType, size: s.size, storagePath: s.storagePath, storageDriver: s.storageDriver, sha256: s.sha256 });

/** Store a file from an event; a file that isn't what it says is dropped (logged), the rest of the event still applies. */
async function keep(t: Tenant, f: FileData | null) {
  if (!f) return null;
  try { return fileOf(await storeUpload(t.id, 'freight', { buffer: Buffer.from(f.base64, 'base64'), originalname: f.fileName })); }
  catch (err) { logger.warn({ err, fileName: f.fileName }, 'file from forwarder refused'); return null; }
}

async function enquiryFor(t: Tenant, f: ForwarderLink, id: string | null) {
  if (!id) return null;
  return (await db.query.freightEnquiries.findFirst({ where: and(eq(E.tenantId, t.id), eq(E.id, id), eq(E.forwarderId, f.id)) })) ?? null;
}

async function ordersFor(t: Tenant, refs: { poErpId: string; poNumber: string }[]) {
  if (!refs.length) return [];
  return db.select().from(PO).where(and(eq(PO.tenantId, t.id), inArray(PO.erpId, refs.map((r) => r.poErpId))));
}

export async function applyForwarderEvent(t: Tenant, f: ForwarderLink, env_: EventEnvelope, delivery: string): Promise<Record<string, unknown>> {
  const [first] = await db.insert(D).values({ forwarderId: f.id, deliveryId: delivery, event: env_.event }).onConflictDoNothing().returning();
  if (!first) return { result: 'already applied' };
  const result = await apply(t, f, env_).catch(async (err) => { await db.delete(D).where(and(eq(D.forwarderId, f.id), eq(D.deliveryId, delivery))); throw err; });
  await db.update(D).set({ result: String(result.result) }).where(and(eq(D.forwarderId, f.id), eq(D.deliveryId, delivery)));
  await db.update(schema.forwarderLinks).set({ lastEventAt: new Date() }).where(eq(schema.forwarderLinks.id, f.id));
  return result;
}

async function apply(t: Tenant, f: ForwarderLink, env_: EventEnvelope): Promise<Record<string, unknown>> {
  switch (env_.event) {
    case 'freight_quotation.sent': return quotationIn(t, f, (env_.data as FreightQuotationData).freightQuotation);
    case 'transport_document.issued': return transportDocumentIn(t, f, (env_.data as TransportDocumentData).transportDocument);
    case 'freight_invoice.issued': return freightInvoiceIn(t, f, (env_.data as FreightInvoiceData).freightInvoice);
    case 'webhook.tested': return { result: 'test received' };
    default: return { result: 'ignored' };
  }
}

async function quotationIn(t: Tenant, f: ForwarderLink, q: FreightQuotationData['freightQuotation']) {
  const e = await enquiryFor(t, f, q.enquiryId);
  if (!e) return { result: 'no such enquiry' };
  if (e.status === 'CANCELLED' || e.status === 'ACCEPTED') return { result: `enquiry is ${e.status.toLowerCase()}` };
  const existing = await db.query.freightQuotations.findFirst({ where: and(eq(Q.enquiryId, e.id), eq(Q.number, q.number)) });
  if (existing && existing.status !== 'RECEIVED') return { result: 'already received' };
  const file = await keep(t, q.document);
  const values = { currency: q.currency, validUntil: q.validUntil, terms: q.terms, options: q.options, ...(file ? { file } : {}), receivedAt: new Date() };
  const row = existing
    ? (await db.update(Q).set(values).where(eq(Q.id, existing.id)).returning())[0]
    : (await db.insert(Q).values({ tenantId: t.id, enquiryId: e.id, number: q.number, ...values }).returning())[0];
  // the forwarder's revision replaces its earlier open quotation for this enquiry
  await db.update(Q).set({ status: 'SUPERSEDED' }).where(and(eq(Q.enquiryId, e.id), eq(Q.status, 'RECEIVED'), ne(Q.id, row.id)));
  await db.update(E).set({ status: 'QUOTED', updatedAt: new Date() }).where(eq(E.id, e.id));
  await audit({ tenantId: t.id, actor: f.name, action: 'FREIGHT_QUOTATION_RECEIVED', detail: { enquiry: e.number, quotation: q.number, options: q.options.length } });
  if (e.requestedByEmail) {
    const best = q.options.map((o) => `${o.label}: ${o.total.currency} ${o.total.amount}${o.transitDays ? `, ${o.transitDays} days` : ''}`).join('\n');
    await sendMail({ tenantId: t.id, to: e.requestedByEmail, subject: `Freight quotation from ${f.name}: ${e.number}`,
      body: `Hello ${e.requestedByName},\n\n${f.name} sent quotation ${q.number} for your freight enquiry ${e.number}${q.validUntil ? `, valid until ${q.validUntil}` : ''}.\n\n${best}\n\nOpen the enquiry to compare and accept an option.`,
      link: `${env.appBaseUrl}/staff/freight/${e.id}` }).catch((err) => logger.warn({ err }, 'quotation email failed'));
  }
  return { result: existing ? 'quotation updated' : 'quotation received', id: row.id };
}

async function transportDocumentIn(t: Tenant, f: ForwarderLink, d: TransportDocumentData['transportDocument']) {
  const pos = await ordersFor(t, d.purchaseOrders);
  const e = await enquiryFor(t, f, d.enquiryId);
  const ships = pos.length ? await db.select({ id: shipments.id }).from(shipments).where(and(inArray(shipments.poId, pos.map((p) => p.id)), ne(shipments.status, 'CANCELLED'))).orderBy(desc(shipments.createdAt)) : [];
  const file = await keep(t, d.document);
  const values = {
    kind: d.kind, final: d.final, carrier: d.carrier, vessel: d.vessel, voyage: d.voyage, flightNo: d.flightNo, portOfLoading: d.portOfLoading, portOfDischarge: d.portOfDischarge,
    etd: d.etd, eta: d.eta, containerNos: d.containerNos, jobRef: d.jobRef, enquiryId: e?.id ?? null, poIds: pos.map((p) => p.id), shipmentIds: ships.map((s) => s.id),
    ...(file ? { file } : {}), updatedAt: new Date(),
  };
  const existing = await db.query.transportDocuments.findFirst({ where: and(eq(TD.tenantId, t.id), eq(TD.forwarderId, f.id), eq(TD.number, d.number)) });
  const row = existing ? (await db.update(TD).set(values).where(eq(TD.id, existing.id)).returning())[0] : (await db.insert(TD).values({ tenantId: t.id, forwarderId: f.id, number: d.number, ...values }).returning())[0];
  await audit({ tenantId: t.id, actor: f.name, action: 'TRANSPORT_DOCUMENT_RECEIVED', detail: { kind: d.kind, number: d.number, final: d.final, orders: pos.map((p) => p.poNumber) } });
  for (const po of pos.filter((p) => p.buyerEmail)) {
    await sendMail({ tenantId: t.id, to: po.buyerEmail!, subject: `${d.kind} ${d.number} for ${po.poNumber}`,
      body: `Hello ${po.buyerName ?? ''},\n\n${f.name} sent the ${d.kind === 'AWB' ? 'air waybill' : 'bill of lading'} ${d.number}${d.final ? '' : ' (draft)'} for purchase order ${po.poNumber}.${d.vessel ? `\nVessel ${d.vessel}${d.voyage ? ` / ${d.voyage}` : ''}` : ''}${d.flightNo ? `\nFlight ${d.flightNo}` : ''}${d.etd ? `\nDeparts ${d.etd}` : ''}${d.eta ? `, arrives ${d.eta}` : ''}`,
      link: `${env.appBaseUrl}/staff/orders/${po.id}` }).catch((err) => logger.warn({ err }, 'BL email failed'));
  }
  return { result: existing ? 'transport document updated' : 'transport document received', id: row.id, orders: pos.length, shipmentNotices: ships.length };
}

async function freightInvoiceIn(t: Tenant, f: ForwarderLink, inv: FreightInvoiceData['freightInvoice']) {
  const existing = await db.query.freightInvoices.findFirst({ where: and(eq(FI.tenantId, t.id), eq(FI.forwarderId, f.id), eq(FI.number, inv.number)) });
  if (existing) return { result: 'already received', id: existing.id };
  const file = await keep(t, inv.document);
  if (!file) return { result: 'refused: the invoice file is not a readable PDF' };
  const pos = await ordersFor(t, inv.purchaseOrders);
  const e = await enquiryFor(t, f, inv.enquiryId);
  const { invoicesOn } = await import('../invoices/config.js');
  const notFiled = !invoicesOn(t) ? 'The Invoices add-on is off' : !f.partyId ? 'Choose the forwarder’s supplier in Administration → Integrations → Freight forwarders' : null;
  const [row] = await db.insert(FI).values({
    tenantId: t.id, forwarderId: f.id, number: inv.number, invoiceDate: inv.invoiceDate, dueDate: inv.dueDate, currency: inv.total.currency, total: inv.total.amount,
    jobRef: inv.jobRef, enquiryId: e?.id ?? null, transportDocumentNumber: inv.transportDocumentNumber, poIds: pos.map((p) => p.id), file, notFiled,
  }).returning();
  let supplierInvoiceId: string | null = null;
  if (!notFiled) {
    const { draftFromFile } = await import('../invoices/capture.js');
    const refs = [pos.length ? `PO ${pos.map((p) => p.poNumber).join(', ')}` : null, inv.transportDocumentNumber ? `BL / AWB ${inv.transportDocumentNumber}` : null, `job ${inv.jobRef}`].filter(Boolean).join(' · ');
    const draft = await draftFromFile(t, { ...file, scanStatus: 'SKIPPED' }, {
      source: 'FORWARDER', by: { name: f.name }, partyId: f.partyId, currency: inv.total.currency, dueDate: inv.dueDate,
      description: `Freight — ${refs}`.slice(0, 500), facts: { invoiceNumber: inv.number, invoiceDate: inv.invoiceDate, total: Number(inv.total.amount) },
    });
    supplierInvoiceId = draft.id;
    await db.update(FI).set({ supplierInvoiceId }).where(eq(FI.id, row.id));
  }
  await audit({ tenantId: t.id, actor: f.name, action: 'FREIGHT_INVOICE_RECEIVED', detail: { number: inv.number, total: `${inv.total.currency} ${inv.total.amount}`, filed: !notFiled, reason: notFiled } });
  return { result: notFiled ? `received, not filed: ${notFiled}` : 'filed as a draft invoice', id: row.id };
}
