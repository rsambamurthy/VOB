import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import crypto from 'node:crypto';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import { breakingChanges, PurchaseOrderData, verifyWebhook } from '@integrata/api-kit';
import { client, login } from './helpers.js';
import { db, schema } from '../src/lib/db.js';
import { sweepWebhooks } from '../src/services/webhooks.js';
import { apiDocument } from '../src/routes/openApi.js';

/** A receiver like Quayly's: records each request with its raw body; /fail answers 500 until `fixed`. */
const got: { url: string; headers: http.IncomingHttpHeaders; body: string }[] = [];
let fixed = false;
const receiver = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => { body += c; });
  req.on('end', () => { got.push({ url: req.url!, headers: req.headers, body }); res.statusCode = req.url === '/fail' && !fixed ? 500 : 200; res.end('ok'); });
});
let base = '';
let acme: typeof schema.tenants.$inferSelect;
let apiKey = '';
const api = (p: string) => client().agent.post(`/api/v1${p}`).set('Authorization', `Bearer ${apiKey}`);

beforeAll(async () => {
  await new Promise<void>((r) => receiver.listen(0, '127.0.0.1', () => r()));
  base = `http://127.0.0.1:${(receiver.address() as any).port}`;
  acme = (await db.query.tenants.findFirst({ where: eq(schema.tenants.slug, 'acme') }))!;
  const admin = await db.query.users.findFirst({ where: eq(schema.users.email, 'admin@acme.test') });
  await db.insert(schema.vendors).values({ tenantId: acme.id, code: 'VND-WH-1', name: 'Harbourline Exports Ltd', vendorType: 'DOMESTIC', contactFirstName: 'Ravi', contactLastName: 'Iyer', contactEmail: 'ravi@harbourline.test',
    contactMobile: '9800000001', status: 'APPROVED', inviteToken: crypto.randomBytes(16).toString('hex'), createdById: admin!.id, consentAt: new Date(), consentVersion: 1 });
  apiKey = (await (await login('admin@acme.test')).post('/api/purchasing/api-keys', { name: 'Webhook test' })).body.key;
});
afterAll(() => { receiver.close(); });

const po = (n: string, over: Record<string, unknown> = {}) => ({
  erpId: `WH-${n}`, poNumber: `PO-WH-${n}`, revision: 0, supplierCode: 'VND-WH-1', currency: 'USD', poDate: '2026-12-01', incoterms: 'FOB',
  lines: [{ erpId: `WH-${n}-1`, lineNo: 1, itemCode: 'PMP-9', description: 'Centrifugal pump', uom: 'EA', quantity: 4, unitPrice: 2500, site: { code: 'WH-CHN', name: 'Chennai Plant' }, needByDate: '2027-01-15' }],
  ...over,
});

describe('webhooks (Administration → Integrations)', () => {
  let endpointId = '', secret = '';

  test('an admin adds an endpoint; the secret is shown once; bad addresses and events are refused; others are refused', async () => {
    const admin = await login('admin@acme.test');
    expect((await admin.post('/api/admin/webhooks', { name: 'Bad', url: 'ftp://x.test/a', events: ['purchase_order.issued'] })).status).toBe(400);
    expect((await admin.post('/api/admin/webhooks', { name: 'Bad', url: `${base}/q`, events: ['po.made'] })).body.error).toMatch(/Unknown event/);
    const r = await admin.post('/api/admin/webhooks', { name: 'Quayly (C&F agent)', url: `${base}/quayly`, events: ['purchase_order.issued', 'purchase_order.revised'] });
    expect(r.status).toBe(201);
    expect(r.body.secret).toMatch(/^whsec_/);
    endpointId = r.body.id; secret = r.body.secret;
    const list = await admin.get('/api/admin/webhooks');
    expect(JSON.stringify(list.body)).not.toContain(secret);
    expect(list.body.events.map((e: any) => e.event)).toContain('shipment.created');
    expect((await (await login('tax@acme.test')).get('/api/admin/webhooks')).status).toBe(403);
    // the receiver's own secret (Quayly gives one) is used and not shown back
    const own = await admin.post('/api/admin/webhooks', { name: 'Own secret', url: `${base}/own`, events: ['purchase_order.issued'], secret: 'whsec_given_by_the_receiver_123' });
    expect(own.body.secret).toBeNull();
    expect((await admin.post('/api/admin/webhooks', { name: 'Short', url: `${base}/own`, events: ['purchase_order.issued'], secret: 'short' })).status).toBe(400);
    // a new secret: the receiver's own (not shown back) or one made here (shown once)
    expect((await admin.post(`/api/admin/webhooks/${own.body.id}/secret`, { secret: 'whsec_receivers_second_secret_456' })).body.secret).toBeNull();
    expect((await admin.post(`/api/admin/webhooks/${own.body.id}/secret`, {})).body.secret).toMatch(/^whsec_/);
    expect((await admin.post(`/api/admin/webhooks/${own.body.id}/secret`, { secret: 'short' })).status).toBe(400);
    await admin.del(`/api/admin/webhooks/${own.body.id}`);
  });

  test('a purchase order issued to the supplier goes out as a signed purchase_order.issued event', async () => {
    got.length = 0;
    expect((await api('/purchase-orders').send(po('1'))).body.created).toBe(1);
    const hit = got.find((g) => g.url === '/quayly')!;
    expect(hit).toBeTruthy();
    const header = (n: string) => hit.headers[n] as string | undefined;
    expect(verifyWebhook({ secret, body: hit.body, header })).toMatchObject({ ok: true, event: 'purchase_order.issued' });
    expect(header('x-vendorgate-signature')).toBeUndefined();
    const e = JSON.parse(hit.body);
    expect(e).toMatchObject({ event: 'purchase_order.issued', product: 'vendorgate', tenant: 'acme', data: { poNumber: 'PO-WH-1', incoterms: 'FOB', total: { amount: '10000.00', currency: 'USD' }, supplier: { code: 'VND-WH-1', name: 'Harbourline Exports Ltd' } } });
    expect(e.data.lines[0]).toMatchObject({ description: 'Centrifugal pump', quantity: 4, uom: 'EA', needByDate: '2027-01-15', shipTo: { code: 'WH-CHN', name: 'Chennai Plant' } });
    expect(e.id).toMatch(/^evt_/);
    expect(PurchaseOrderData.safeParse(e.data).success).toBe(true); // the shared contract Quayly reads with
    const log = await (await login('admin@acme.test')).get(`/api/admin/webhooks/${endpointId}/deliveries`);
    expect(log.body[0]).toMatchObject({ event: 'purchase_order.issued', status: 'SENT', httpStatus: 200 });
  });

  test('a revision sends purchase_order.revised; events not chosen are not sent', async () => {
    got.length = 0;
    await api('/purchase-orders').send(po('1', { revision: 1, lines: [{ ...po('1').lines[0], quantity: 6 }] }));
    expect(got.filter((g) => g.url === '/quayly').map((g) => JSON.parse(g.body).event)).toEqual(['purchase_order.revised']);
  });

  test('a failing receiver is retried on schedule; an admin can resend; the test button sends webhook.tested', async () => {
    const admin = await login('admin@acme.test');
    const r = await admin.post('/api/admin/webhooks', { name: 'Flaky', url: `${base}/fail`, events: ['purchase_order.issued'] });
    await api('/purchase-orders').send(po('2'));
    let log = (await admin.get(`/api/admin/webhooks/${r.body.id}/deliveries`)).body;
    expect(log[0]).toMatchObject({ status: 'FAILED', attempts: 1, httpStatus: 500, error: 'The receiver answered 500' });
    expect(new Date(log[0].nextAttemptAt).getTime()).toBeGreaterThan(Date.now() + 50_000);
    await db.update(schema.webhookDeliveries).set({ nextAttemptAt: new Date(Date.now() - 1000) }).where(eq(schema.webhookDeliveries.id, log[0].id));
    fixed = true;
    expect((await sweepWebhooks()).retried).toBeGreaterThanOrEqual(1);
    log = (await admin.get(`/api/admin/webhooks/${r.body.id}/deliveries`)).body;
    expect(log[0]).toMatchObject({ status: 'SENT', attempts: 2 });
    expect((await admin.post(`/api/admin/webhooks/deliveries/${log[0].id}/resend`)).body.status).toBe('SENT');
    expect((await admin.post(`/api/admin/webhooks/${endpointId}/test`)).body).toMatchObject({ event: 'webhook.tested', status: 'SENT' });
    await admin.patch(`/api/admin/webhooks/${r.body.id}`, { active: false });
    got.length = 0;
    await api('/purchase-orders').send(po('3'));
    expect(got.some((g) => g.url === '/fail')).toBe(false);
  });
});

describe('public API: Idempotency-Key and OpenAPI', () => {
  test('the same Idempotency-Key gets the first answer again; a different body is refused', async () => {
    const key = `idem-${crypto.randomUUID()}`;
    const a = await api('/purchase-orders').set('Idempotency-Key', key).send(po('9'));
    const b = await api('/purchase-orders').set('Idempotency-Key', key).send(po('9'));
    expect(a.body.created).toBe(1);
    expect(b.body).toEqual(a.body);
    expect(b.headers['idempotent-replayed']).toBe('true');
    expect((await api('/purchase-orders').set('Idempotency-Key', key).send(po('10'))).status).toBe(422);
  });

  test('/api/v1/openapi.json describes the API; no breaking change against docs/openapi.json', async () => {
    const r = await client().agent.get('/api/v1/openapi.json');
    expect(r.status).toBe(200);
    expect(r.body.openapi).toBe('3.1.0');
    expect(r.body.paths['/purchase-orders'].post.parameters.some((p: any) => p.name === 'Idempotency-Key')).toBe(true);
    const file = path.resolve(__dirname, '../../docs/openapi.json');
    if (process.env.UPDATE_OPENAPI === '1') fs.writeFileSync(file, JSON.stringify(apiDocument(), null, 2) + '\n');
    const released = JSON.parse(fs.readFileSync(file, 'utf8'));
    expect(breakingChanges(released, apiDocument())).toEqual([]);
  });
});
