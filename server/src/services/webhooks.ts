/**
 * Webhooks (Administration → Integrations): signed events to other systems — another Integrata product such as Quayly
 * (a C&F agent's workspace), or the customer's own. Envelope and signature from the API kit (`X-Integrata-*`).
 * Each event is a delivery row per subscribed endpoint; failures retry on the kit's schedule (1 min … 6 h) through the
 * `webhooks.sweep` job and then stop (GAVE_UP, audited). Separate from the ERP connector, which keeps its own messages.
 */
import { and, desc, eq, inArray, lte } from 'drizzle-orm';
import { envelope, newSigningSecret, postWebhook, retryDelay, webhookHeaders, type PurchaseOrderData as PurchaseOrderDataT } from '@integrata/api-kit';
import { db, schema } from '../lib/db.js';
import { env } from '../lib/env.js';
import { audit } from '../lib/audit.js';
import { decrypt, encrypt } from '../lib/crypto.js';
import { HttpError } from '../lib/http.js';
import { logger } from '../lib/logger.js';
import { defineJob, enqueue } from '../jobs/queue.js';
import { hasFeature } from './limits.js';
import { toGenericVendor } from '../lib/erpMapper.js';
import type { PurchaseOrder, Tenant } from '../db/schema.js';

const { webhookEndpoints, webhookDeliveries, tenants, poLines, vendors, legalEntities, sites } = schema;

/** The events a workspace can subscribe to (glossary names, object.past_tense_verb). */
export const WEBHOOK_EVENTS = [
  { event: 'purchase_order.issued', label: 'Purchase order issued to the supplier', feature: 'collab' },
  { event: 'purchase_order.revised', label: 'Purchase order revised', feature: 'collab' },
  { event: 'purchase_order.accepted', label: 'Purchase order accepted by the supplier', feature: 'collab' },
  { event: 'shipment.created', label: 'Shipment notice (ASN) sent by the supplier', feature: 'collab' },
  { event: 'shipment.cancelled', label: 'Shipment notice cancelled', feature: 'collab' },
  { event: 'invoice.approved', label: 'Supplier invoice approved', feature: 'collab' },
  { event: 'readiness_notice.submitted', label: 'Supplier says the goods are ready (readiness notice)', feature: 'collab' },
  { event: 'readiness_notice.cancelled', label: 'Readiness notice withdrawn', feature: 'collab' },
] as const;
/** Sent only to the forwarder they are for (services/freight), never by subscription. */
export type DirectedEvent = 'freight_enquiry.requested' | 'freight_enquiry.cancelled' | 'freight_quotation.accepted';
export type WebhookEvent = (typeof WEBHOOK_EVENTS)[number]['event'] | 'webhook.tested' | DirectedEvent;

const rules = () => ({ requireHttps: env.isProd, allowPrivate: !env.isProd || env.int.ERP_ALLOW_PRIVATE_HOSTS === 'true' });
export const eventsFor = (t: Tenant) => WEBHOOK_EVENTS.filter((e) => hasFeature(t, e.feature as never));

/** Send `event` to every active endpoint of the workspace that subscribed to it. Never throws (logged). */
export async function publishEvent(tenantId: string, event: WebhookEvent, data: unknown, o: { endpointId?: string } = {}) {
  try {
    const endpoints = (await db.select().from(webhookEndpoints).where(and(eq(webhookEndpoints.tenantId, tenantId), eq(webhookEndpoints.active, true))))
      .filter((e) => (o.endpointId ? e.id === o.endpointId : event === 'webhook.tested' || e.events.includes(event)));
    if (!endpoints.length) return [];
    const t = await db.query.tenants.findFirst({ where: eq(tenants.id, tenantId) });
    const env_ = envelope({ event, product: 'vendorgate', tenant: t?.slug ?? tenantId, data });
    const rows = await db.insert(webhookDeliveries).values(endpoints.map((e) => ({ tenantId, endpointId: e.id, eventId: env_.id, event, body: env_ }))).returning({ id: webhookDeliveries.id });
    for (const r of rows) await enqueue('webhook.deliver', { id: r.id });
    return rows.map((r) => r.id);
  } catch (err) {
    logger.warn({ err, event }, 'webhook publish failed');
    return [];
  }
}

/** One attempt for one delivery. */
export async function deliver(id: string) {
  const d = await db.query.webhookDeliveries.findFirst({ where: eq(webhookDeliveries.id, id) });
  if (!d || d.status === 'SENT' || d.status === 'GAVE_UP') return d;
  const ep = await db.query.webhookEndpoints.findFirst({ where: eq(webhookEndpoints.id, d.endpointId) });
  if (!ep || !ep.active) { await db.update(webhookDeliveries).set({ status: 'GAVE_UP', error: 'The endpoint was switched off or removed' }).where(eq(webhookDeliveries.id, id)); return d; }
  const json = JSON.stringify(d.body);
  const headers = webhookHeaders({ secret: decrypt(ep.secretEnc), body: json, event: d.event, delivery: d.id, product: 'VendorGate' });
  const r = await postWebhook(ep.url, json, headers, rules());
  const attempts = d.attempts + 1;
  const wait = r.ok ? null : retryDelay(attempts);
  const status = r.ok ? 'SENT' : wait === null ? 'GAVE_UP' : 'FAILED';
  const [row] = await db.update(webhookDeliveries).set({
    status, attempts, httpStatus: r.status, error: r.error, response: r.response,
    nextAttemptAt: wait === null ? null : new Date(Date.now() + wait * 1000), sentAt: r.ok ? new Date() : d.sentAt,
  }).where(eq(webhookDeliveries.id, id)).returning();
  if (status === 'GAVE_UP') await audit({ tenantId: d.tenantId, actor: 'system', action: 'WEBHOOK_GAVE_UP', detail: { endpoint: ep.name, event: d.event, error: r.error } });
  return row;
}

defineJob<{ id: string }>('webhook.deliver', async ({ id }) => { await deliver(id); }, { retryLimit: 0, expireInSeconds: 120 });

/** Every minute: deliveries whose retry time has come; old Idempotency-Key answers are dropped. */
export async function sweepWebhooks() {
  const due = await db.select({ id: webhookDeliveries.id }).from(webhookDeliveries)
    .where(and(eq(webhookDeliveries.status, 'FAILED'), lte(webhookDeliveries.nextAttemptAt, new Date()))).limit(200);
  for (const d of due) await deliver(d.id).catch((err) => logger.warn({ err }, 'webhook retry failed'));
  await (await import('./apiIdempotency.js')).dropOldIdempotencyKeys();
  return { retried: due.length };
}
defineJob('webhooks.sweep', async () => { await sweepWebhooks(); }, { retryLimit: 0, expireInSeconds: 50, policy: 'singleton' });

/* ---------------- Administration ---------------- */

const view = (e: typeof webhookEndpoints.$inferSelect) => ({ id: e.id, name: e.name, url: e.url, events: e.events, active: e.active, createdAt: e.createdAt });

export const listEndpoints = async (tenantId: string) =>
  (await db.select().from(webhookEndpoints).where(eq(webhookEndpoints.tenantId, tenantId)).orderBy(desc(webhookEndpoints.createdAt))).map(view);

async function checkInput(t: Tenant, input: { url?: string; events?: string[] }) {
  if (input.url !== undefined) {
    const { checkTarget, TARGET_MESSAGES } = await import('@integrata/api-kit');
    const bad = await checkTarget(input.url, rules());
    if (bad) throw new HttpError(400, TARGET_MESSAGES[bad]);
  }
  if (input.events) {
    const allowed = new Set(eventsFor(t).map((e) => e.event as string));
    const unknown = input.events.filter((e) => !allowed.has(e));
    if (unknown.length) throw new HttpError(400, `Unknown event: ${unknown.join(', ')}`);
    if (!input.events.length) throw new HttpError(400, 'Choose at least one event');
  }
}

/**
 * Returns the signing secret once. The receiver may have given one (Quayly shows an address and a secret to paste here);
 * otherwise one is made.
 */
export async function createEndpoint(t: Tenant, actor: { id: string; name: string }, input: { name: string; url: string; events: string[]; secret?: string }) {
  await checkInput(t, input);
  const secret = input.secret || newSigningSecret();
  const [e] = await db.insert(webhookEndpoints).values({ tenantId: t.id, name: input.name, url: input.url, events: input.events, secretEnc: encrypt(secret), createdById: actor.id }).returning();
  await audit({ tenantId: t.id, actor: actor.name, action: 'WEBHOOK_CREATED', detail: { name: e.name, url: e.url, events: e.events, ownSecret: !!input.secret } });
  return { ...view(e), secret: input.secret ? null : secret };
}

export async function updateEndpoint(t: Tenant, actor: { name: string }, id: string, input: { name?: string; url?: string; events?: string[]; active?: boolean }) {
  await checkInput(t, input);
  const [e] = await db.update(webhookEndpoints).set(input).where(and(eq(webhookEndpoints.tenantId, t.id), eq(webhookEndpoints.id, id))).returning();
  if (!e) throw new HttpError(404, 'Not found');
  await audit({ tenantId: t.id, actor: actor.name, action: 'WEBHOOK_CHANGED', detail: { name: e.name, ...input } });
  return view(e);
}

/** A new signing secret (made here and shown once, or the receiver's); the old one stops working at once. */
export async function rotateSecret(t: Tenant, actor: { name: string }, id: string, given?: string) {
  const secret = given || newSigningSecret();
  const [e] = await db.update(webhookEndpoints).set({ secretEnc: encrypt(secret) }).where(and(eq(webhookEndpoints.tenantId, t.id), eq(webhookEndpoints.id, id))).returning();
  if (!e) throw new HttpError(404, 'Not found');
  await audit({ tenantId: t.id, actor: actor.name, action: 'WEBHOOK_SECRET_ROTATED', detail: { name: e.name, ownSecret: !!given } });
  return { secret: given ? null : secret };
}

export async function deleteEndpoint(t: Tenant, actor: { name: string }, id: string) {
  const [e] = await db.delete(webhookEndpoints).where(and(eq(webhookEndpoints.tenantId, t.id), eq(webhookEndpoints.id, id))).returning();
  if (!e) throw new HttpError(404, 'Not found');
  await audit({ tenantId: t.id, actor: actor.name, action: 'WEBHOOK_DELETED', detail: { name: e.name, url: e.url } });
}

/** Send a `webhook.tested` event to one endpoint now and answer with the result. */
export async function testEndpoint(t: Tenant, id: string) {
  const ep = await db.query.webhookEndpoints.findFirst({ where: and(eq(webhookEndpoints.tenantId, t.id), eq(webhookEndpoints.id, id)) });
  if (!ep) throw new HttpError(404, 'Not found');
  const env_ = envelope({ event: 'webhook.tested', product: 'vendorgate', tenant: t.slug, data: { message: 'Test from VendorGate', endpoint: ep.name } });
  const [d] = await db.insert(webhookDeliveries).values({ tenantId: t.id, endpointId: ep.id, eventId: env_.id, event: env_.event, body: env_ }).returning();
  return deliveryView((await deliver(d.id))!);
}

const deliveryView = (d: typeof webhookDeliveries.$inferSelect) => ({ id: d.id, event: d.event, eventId: d.eventId, status: d.status, attempts: d.attempts, httpStatus: d.httpStatus, error: d.error, response: d.response, nextAttemptAt: d.nextAttemptAt, sentAt: d.sentAt, createdAt: d.createdAt, body: d.body });

export async function deliveriesFor(t: Tenant, endpointId: string) {
  const rows = await db.select().from(webhookDeliveries).where(and(eq(webhookDeliveries.tenantId, t.id), eq(webhookDeliveries.endpointId, endpointId))).orderBy(desc(webhookDeliveries.createdAt)).limit(50);
  return rows.map(deliveryView);
}

/** Send a delivery again now (any status). */
export async function resend(t: Tenant, actor: { name: string }, id: string) {
  const [d] = await db.update(webhookDeliveries).set({ status: 'PENDING', attempts: 0, nextAttemptAt: null }).where(and(eq(webhookDeliveries.tenantId, t.id), eq(webhookDeliveries.id, id))).returning();
  if (!d) throw new HttpError(404, 'Not found');
  await audit({ tenantId: t.id, actor: actor.name, action: 'WEBHOOK_RESENT', detail: { event: d.event, eventId: d.eventId } });
  return deliveryView((await deliver(d.id))!);
}

/* ---------------- event data ---------------- */

const num = (v: unknown) => (v === null || v === undefined ? null : Number(v));
const amount = (v: unknown, currency: string) => (v === null || v === undefined ? null : { amount: Number(v).toFixed(2), currency });

/**
 * A purchase order as other systems see it: header, buyer, supplier (name, code, country, city), ship-to sites and lines.
 * What a C&F agent needs to project a shipment (Quayly). No prices beyond the PO total.
 */
export async function purchaseOrderData(po: PurchaseOrder): Promise<PurchaseOrderDataT> {
  const [lines, v, entity] = await Promise.all([
    db.select().from(poLines).where(eq(poLines.poId, po.id)).orderBy(poLines.lineNo),
    po.vendorId ? db.query.vendors.findFirst({ where: eq(vendors.id, po.vendorId) }) : null,
    po.entityId ? db.query.legalEntities.findFirst({ where: eq(legalEntities.id, po.entityId) }) : null,
  ]);
  const siteIds = [...new Set(lines.map((l) => l.siteId).filter((x): x is string => !!x))];
  const siteRows = siteIds.length ? await db.select().from(sites).where(inArray(sites.id, siteIds)) : [];
  const site = new Map(siteRows.map((s) => [s.id, s]));
  const g = v ? toGenericVendor(v) : null;
  return {
    poNumber: po.poNumber, erpId: po.erpId, revision: po.revision, status: po.status, acceptance: po.acceptance,
    poDate: po.poDate, currency: po.currency, total: amount(po.total, po.currency), incoterms: po.incoterms, paymentTerms: po.paymentTerms,
    buyer: { entity: entity ? { code: entity.code, name: entity.name } : null, name: po.buyerName, email: po.buyerEmail },
    supplier: { code: po.supplierCode, name: g?.name ?? null, country: g?.address.country || null, city: g?.address.city || null },
    lines: lines.map((l) => ({
      lineNo: l.lineNo, itemCode: l.itemCode, description: l.description, quantity: num(l.quantity), uom: l.uom, hsn: l.hsn,
      needByDate: l.needByDate, promisedDate: l.promisedDate, shipTo: l.siteId && site.get(l.siteId) ? { code: site.get(l.siteId)!.code, name: site.get(l.siteId)!.name } : null,
    })),
  };
}
