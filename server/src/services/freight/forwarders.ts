/**
 * Freight forwarders on Quayly (Administration → Integrations → Freight forwarders). One link holds both directions:
 *  - out: a webhook endpoint to the forwarder's Quayly address (purchase orders, shipment notices, readiness notices by
 *    subscription; freight enquiries and acceptances directed to this forwarder only — services/webhooks.ts);
 *  - in: /api/v1/inbound/quayly/<token>, signed with this link's own secret (quotations, BL / AWB, freight invoices).
 * The party is the forwarder as a supplier: freight invoices are filed against it (Invoices add-on).
 */
import crypto from 'node:crypto';
import { and, desc, eq } from 'drizzle-orm';
import { newSigningSecret } from '@integrata/api-kit';
import { db, schema } from '../../lib/db.js';
import { HttpError } from '../../lib/http.js';
import { decrypt, encrypt } from '../../lib/crypto.js';
import { audit } from '../../lib/audit.js';
import { env } from '../../lib/env.js';
import type { Tenant } from '../../db/schema.js';
import { createEndpoint, deleteEndpoint, updateEndpoint } from '../webhooks.js';

const { forwarderLinks: F, webhookEndpoints: W, parties: P } = schema;

/** What a forwarder's Quayly receives by subscription (freight enquiries and acceptances always go to it directly). */
export const FORWARDER_EVENTS = ['purchase_order.issued', 'purchase_order.revised', 'purchase_order.accepted', 'shipment.created', 'shipment.cancelled', 'readiness_notice.submitted', 'readiness_notice.cancelled'];

export const inboundAddress = (token: string) => `${env.appBaseUrl}/api/v1/inbound/quayly/${token}`;

async function view(t: Tenant, f: typeof F.$inferSelect) {
  const [ep, party] = await Promise.all([
    db.query.webhookEndpoints.findFirst({ where: eq(W.id, f.endpointId) }),
    f.partyId ? db.query.parties.findFirst({ where: eq(P.id, f.partyId), columns: { id: true, code: true, name: true } }) : null,
  ]);
  return { id: f.id, name: f.name, active: f.active, lastEventAt: f.lastEventAt, createdAt: f.createdAt, inboundAddress: inboundAddress(f.inboundToken),
    party: party ?? null, endpoint: ep ? { id: ep.id, url: ep.url, events: ep.events, active: ep.active } : null };
}

export async function listForwarders(t: Tenant) {
  const rows = await db.select().from(F).where(eq(F.tenantId, t.id)).orderBy(desc(F.createdAt));
  return Promise.all(rows.map((f) => view(t, f)));
}

export async function getForwarder(t: Tenant, id: string) {
  const f = await db.query.forwarderLinks.findFirst({ where: and(eq(F.tenantId, t.id), eq(F.id, id)) });
  if (!f) throw new HttpError(404, 'Not found');
  return f;
}

async function checkParty(t: Tenant, partyId: string | null | undefined) {
  if (!partyId) return null;
  const p = await db.query.parties.findFirst({ where: and(eq(P.tenantId, t.id), eq(P.id, partyId)) });
  if (!p || p.kind !== 'SUPPLIER') throw new HttpError(400, 'Choose the forwarder from your suppliers in Business Partners');
  return p.id;
}

/**
 * Connect a forwarder: their Quayly address and secret (from Quayly → Administration → Integrations) become the outbound
 * endpoint; an inbound address and secret are made for their replies (shown once, to paste into their Quayly).
 */
export async function createForwarder(t: Tenant, actor: { id: string; name: string }, input: { name: string; url: string; secret: string; partyId?: string | null }) {
  if (!/\/api\/v1\/inbound\/vendorgate\/[A-Za-z0-9_-]{16,}$/.test(new URL(input.url).pathname)) throw new HttpError(400, 'Paste the address the forwarder’s Quayly shows for you (it ends in /api/v1/inbound/vendorgate/…)');
  const partyId = await checkParty(t, input.partyId);
  const ep = await createEndpoint(t, actor, { name: `${input.name} (forwarder)`, url: input.url, events: FORWARDER_EVENTS, secret: input.secret });
  const token = crypto.randomBytes(18).toString('base64url');
  const secret = newSigningSecret();
  const [f] = await db.insert(F).values({ tenantId: t.id, name: input.name, partyId, endpointId: ep.id, inboundToken: token, inboundSecretEnc: encrypt(secret), createdById: actor.id }).returning();
  await audit({ tenantId: t.id, actor: actor.name, action: 'FORWARDER_CONNECTED', detail: { name: f.name, url: input.url } });
  return { ...(await view(t, f)), inboundSecret: secret };
}

export async function updateForwarder(t: Tenant, actor: { name: string }, id: string, input: { name?: string; partyId?: string | null; active?: boolean; url?: string }) {
  const f = await getForwarder(t, id);
  const patch: Partial<typeof F.$inferInsert> = {};
  if (input.name !== undefined) patch.name = input.name;
  if (input.partyId !== undefined) patch.partyId = await checkParty(t, input.partyId);
  if (input.active !== undefined) patch.active = input.active;
  if (input.url !== undefined || input.active !== undefined) await updateEndpoint(t, actor, f.endpointId, { ...(input.url !== undefined ? { url: input.url } : {}), ...(input.active !== undefined ? { active: input.active } : {}) });
  const [row] = Object.keys(patch).length ? await db.update(F).set(patch).where(eq(F.id, f.id)).returning() : [f];
  await audit({ tenantId: t.id, actor: actor.name, action: 'FORWARDER_CHANGED', detail: { name: row.name, ...input } });
  return view(t, row);
}

/** A new secret for the forwarder's replies (shown once); the old one stops working at once. */
export async function newInboundSecret(t: Tenant, actor: { name: string }, id: string) {
  const f = await getForwarder(t, id);
  const secret = newSigningSecret();
  await db.update(F).set({ inboundSecretEnc: encrypt(secret) }).where(eq(F.id, f.id));
  await audit({ tenantId: t.id, actor: actor.name, action: 'FORWARDER_SECRET_ROTATED', detail: { name: f.name } });
  return { inboundSecret: secret };
}

export async function deleteForwarder(t: Tenant, actor: { id: string; name: string }, id: string) {
  const f = await getForwarder(t, id);
  const used = await db.query.freightEnquiries.findFirst({ where: eq(schema.freightEnquiries.forwarderId, f.id), columns: { id: true } });
  if (used) throw new HttpError(409, 'This forwarder has freight enquiries. Switch it off instead.');
  await db.delete(F).where(eq(F.id, f.id));
  await deleteEndpoint(t, actor, f.endpointId);
  await audit({ tenantId: t.id, actor: actor.name, action: 'FORWARDER_REMOVED', detail: { name: f.name } });
}

/** The link for an inbound address, with its secret and workspace (for the signature check). */
export async function forwarderForToken(token: string) {
  const f = await db.query.forwarderLinks.findFirst({ where: and(eq(F.inboundToken, token), eq(F.active, true)) });
  if (!f) return null;
  const tenant = await db.query.tenants.findFirst({ where: eq(schema.tenants.id, f.tenantId) });
  if (!tenant) return null;
  return { forwarder: f, tenant, secret: decrypt(f.inboundSecretEnc) };
}

/** Active forwarders to choose from when asking for freight rates. */
export async function forwarderOptions(t: Tenant) {
  return db.select({ id: F.id, name: F.name }).from(F).where(and(eq(F.tenantId, t.id), eq(F.active, true))).orderBy(F.name);
}
