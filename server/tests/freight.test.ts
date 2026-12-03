/**
 * Freight with a forwarder on Quayly: forwarder link (both directions), the supplier's readiness notice, a freight enquiry
 * to that forwarder only, its quotation back (signed), acceptance, BL / AWB on the order and its shipment notice, and the
 * freight invoice filed into Invoices. A stand-in Quayly records what VendorGate sends and checks each signature.
 */
import http from 'node:http';
import crypto from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { and, desc, eq } from 'drizzle-orm';
import { envelope, EVENT_DATA, verifyWebhook, webhookHeaders } from '@integrata/api-kit';
import { client, login } from './helpers.js';
import { db, schema } from '../src/lib/db.js';

const QUAYLY_SECRET = 'whsec_quayly_side_secret_0123456789';
const got: { event: string; ok: boolean; body: any; path: string }[] = [];
const quayly = http.createServer((req, res) => {
  const chunks: Buffer[] = []; req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    const body = Buffer.concat(chunks);
    const v = verifyWebhook({ secret: QUAYLY_SECRET, body, header: (n) => req.headers[n.toLowerCase()] as string | undefined });
    got.push({ event: String(req.headers['x-integrata-event']), ok: v.ok, body: JSON.parse(body.toString()), path: req.url ?? '' });
    res.writeHead(200, { 'Content-Type': 'application/json' }); res.end('{"received":true,"result":"ok"}');
  });
});
const other = http.createServer((req, res) => { got.push({ event: `OTHER:${req.headers['x-integrata-event']}`, ok: false, body: null, path: '' }); res.writeHead(200); res.end('{}'); });

let acme: typeof schema.tenants.$inferSelect;
let poId = '', lineIds: string[] = [], apiKey = '';
let fwd: { id: string; inboundAddress: string; inboundSecret: string };
let partyId = '';
const pdf = Buffer.from('%PDF-1.4\n1 0 obj << /Type /Catalog >> endobj\n%%EOF');

let supplierClient: ReturnType<typeof client> | undefined;
async function supplier() {
  if (supplierClient) return supplierClient;
  const c = client();
  const r = await c.post('/api/vendor-auth/email/request', { workspace: 'acme', email: 'ship@harbourline.test' });
  await c.post('/api/vendor-auth/email/verify', { workspace: 'acme', email: 'ship@harbourline.test', code: r.body.devOtp });
  return (supplierClient = c);
}
/** Quayly answering: a signed event to VendorGate's inbound address for the forwarder. */
async function fromQuayly(event: string, data: unknown, o: { secret?: string; delivery?: string; address?: string } = {}) {
  const env = envelope({ event, product: 'quayly', tenant: 'harbour-freight', data });
  const body = JSON.stringify(env);
  const url = new URL(o.address ?? fwd.inboundAddress);
  return client().agent.post(url.pathname).set(webhookHeaders({ secret: o.secret ?? fwd.inboundSecret, body, event, delivery: o.delivery ?? env.id, product: 'Quayly' })).set('Content-Type', 'application/json').send(body);
}
const lastMail = (to: string) => db.query.emailOutbox.findFirst({ where: eq(schema.emailOutbox.to, to), orderBy: desc(schema.emailOutbox.createdAt) });

beforeAll(async () => {
  await new Promise<void>((r) => quayly.listen(0, '127.0.0.1', r));
  await new Promise<void>((r) => other.listen(0, '127.0.0.1', r));
  acme = (await db.query.tenants.findFirst({ where: eq(schema.tenants.slug, 'acme') }))!;
  const admin = await db.query.users.findFirst({ where: eq(schema.users.email, 'admin@acme.test') });
  const [v] = await db.insert(schema.vendors).values({ tenantId: acme.id, code: 'VND-FRT-1', name: 'Harbourline Exports', vendorType: 'IMPORT', contactFirstName: 'Li', contactLastName: 'Wei', contactEmail: 'ship@harbourline.test',
    contactMobile: '9800000077', status: 'APPROVED', inviteToken: crypto.randomBytes(16).toString('hex'), createdById: admin!.id, consentAt: new Date(), consentVersion: 1, profile: { basic: { vendorName: 'Harbourline Exports' } } as any }).returning();
  await db.insert(schema.supplierCodes).values({ tenantId: acme.id, vendorId: v.id, code: 'SUP-FRT-1' });
  const [p] = await db.insert(schema.parties).values({ tenantId: acme.id, kind: 'SUPPLIER', code: 'SUP-FRT-90', name: 'Harbour Freight (C&F)', country: 'IN', createdByName: 'test' }).returning();
  partyId = p.id;
  const a = await login('admin@acme.test');
  apiKey = (await a.post('/api/purchasing/api-keys', { name: 'Freight tests' })).body.key;
  const r = await client().agent.post('/api/v1/purchase-orders').set('Authorization', `Bearer ${apiKey}`).send({
    erpId: 'FRT-1', poNumber: 'PO-FRT-1', supplierCode: 'SUP-FRT-1', buyer: { name: 'Anita Rao', email: 'admin@acme.test' }, currency: 'USD', poDate: '2026-12-01', incoterms: 'FOB Ningbo',
    lines: [{ erpId: 'FRT-1-1', lineNo: 1, itemCode: 'PMP-9', description: 'Centrifugal pump', uom: 'EA', quantity: 12, unitPrice: 2000, hsn: '841370', needByDate: '2027-02-10' }],
  });
  expect(r.body.created).toBe(1);
  const po = (await db.query.purchaseOrders.findFirst({ where: and(eq(schema.purchaseOrders.tenantId, acme.id), eq(schema.purchaseOrders.erpId, 'FRT-1')) }))!;
  poId = po.id;
  lineIds = (await db.select().from(schema.poLines).where(eq(schema.poLines.poId, poId))).map((l) => l.id);
  expect((await (await supplier()).post(`/api/vendor/orders/${poId}/accept`, {})).status).toBe(200);
});
afterAll(() => { quayly.close(); other.close(); });

describe('freight with a forwarder on Quayly', () => {
  test('connect: their Quayly address and secret out, our address and secret back (shown once)', async () => {
    const admin = await login('admin@acme.test');
    expect((await (await login('tax@acme.test')).get('/api/admin/forwarders')).status).toBe(403);
    const port = (quayly.address() as AddressInfo).port;
    expect((await admin.post('/api/admin/forwarders', { name: 'Harbour Freight', url: `http://127.0.0.1:${port}/hook`, secret: QUAYLY_SECRET })).body.error).toMatch(/inbound\/vendorgate/);
    const r = await admin.post('/api/admin/forwarders', { name: 'Harbour Freight', url: `http://127.0.0.1:${port}/api/v1/inbound/vendorgate/qy_token_abcdefghij`, secret: QUAYLY_SECRET, partyId });
    expect(r.status).toBe(201);
    expect(r.body.inboundSecret).toMatch(/^whsec_/);
    expect(r.body.inboundAddress).toMatch(/\/api\/v1\/inbound\/quayly\/[A-Za-z0-9_-]{24}$/);
    expect(r.body.endpoint.events).toContain('readiness_notice.submitted');
    fwd = r.body;
    // a second forwarder, to prove enquiries go to the chosen one only
    const p2 = (other.address() as AddressInfo).port;
    expect((await admin.post('/api/admin/forwarders', { name: 'Other Forwarder', url: `http://127.0.0.1:${p2}/api/v1/inbound/vendorgate/other_token_abcdef`, secret: 'whsec_other_secret_0123456789ab' })).status).toBe(201);
    const list = (await admin.get('/api/admin/forwarders')).body;
    expect(list.forwarders.map((f: any) => f.name)).toEqual(expect.arrayContaining(['Harbour Freight', 'Other Forwarder']));
    expect(JSON.stringify(list)).not.toContain(fwd.inboundSecret); // secrets are never returned again
  });

  test('the supplier says the goods are ready: the buyer is told and subscribed forwarders get readiness_notice.submitted', async () => {
    const s = await supplier();
    expect((await s.post(`/api/vendor/collab/orders/${poId}/readiness`, { readyDate: '2027-01-05', pickup: { name: '' }, contact: { name: 'Li Wei' } })).status).toBe(400);
    const r = await s.post(`/api/vendor/collab/orders/${poId}/readiness`, { readyDate: '2027-01-05', pickup: { name: 'Harbourline factory', city: 'Ningbo', country: 'CN' }, contact: { name: 'Li Wei', email: 'li@harbourline.test' },
      packages: 12, packageType: 'crates', grossWeightKg: 4800, volumeCbm: 22.5, lines: [{ lineId: lineIds[0], quantity: 12 }] });
    expect(r.status).toBe(201);
    expect(r.body.number).toMatch(/^RN-\d{4}-0001$/);
    const ev = got.find((g) => g.event === 'readiness_notice.submitted' && g.body.data.readinessNotice.poNumber === 'PO-FRT-1')!;
    expect(ev.ok).toBe(true);
    expect(EVENT_DATA['readiness_notice.submitted'].parse(ev.body.data).readinessNotice.grossWeightKg).toBe(4800);
    expect((await lastMail('admin@acme.test'))?.subject).toContain('Goods ready: PO-FRT-1');
    expect((await s.get(`/api/vendor/collab/orders/${poId}`)).body.readiness[0].number).toBe(r.body.number);
  });

  let enquiryId = '';
  test('the buyer asks one forwarder for rates; the form starts from the order and the readiness notice', async () => {
    const admin = await login('admin@acme.test');
    const d = (await admin.get(`/api/freight/enquiries/draft?poIds=${poId}`)).body;
    expect(d.draft).toMatchObject({ incoterms: 'FOB Ningbo', readyDate: '2027-01-05', deliverBy: '2027-02-10', origin: { name: 'Harbourline factory', city: 'Ningbo' }, cargo: { packages: 12, grossWeightKg: 4800, hsCode: '841370' } });
    expect(d.forwarders.map((f: any) => f.name)).toContain('Harbour Freight');
    const body = { ...d.draft, forwarderId: fwd.id, mode: 'FCL', destination: { name: 'Chennai plant', port: 'INMAA', country: 'IN' }, origin: { ...d.draft.origin, port: 'CNNGB' }, cargo: { ...d.draft.cargo, containers: [] } };
    expect((await admin.post('/api/freight/enquiries', body)).body.error).toMatch(/containers/);
    const before = got.length;
    const r = await admin.post('/api/freight/enquiries', { ...body, cargo: { ...body.cargo, containers: [{ type: '20GP', count: 1 }] } });
    expect(r.status).toBe(201);
    enquiryId = r.body.enquiry.id;
    const sent = got.slice(before);
    expect(sent.map((g) => g.event)).toEqual(['freight_enquiry.requested']); // to Harbour Freight only
    expect(sent[0].ok).toBe(true);
    const fe = EVENT_DATA['freight_enquiry.requested'].parse(sent[0].body.data).freightEnquiry;
    expect(fe).toMatchObject({ id: enquiryId, mode: 'FCL', purchaseOrders: [{ poErpId: 'FRT-1', poNumber: 'PO-FRT-1' }], requestedBy: { email: 'admin@acme.test' } });
    expect((await (await login('tax@acme.test')).post('/api/freight/enquiries', body)).status).toBe(403);
  });

  let quotationId = '';
  const quotation = (number: string, total = '1320.00') => ({ freightQuotation: {
    enquiryId, number, currency: 'USD', validUntil: '2099-12-31', terms: 'Subject to space', document: { fileName: `${number}.pdf`, contentType: 'application/pdf', base64: pdf.toString('base64') },
    options: [{ index: 0, label: 'Option A', mode: 'FCL', transitDays: 18, tax: null, total: { amount: total, currency: 'USD' },
      sections: [{ name: 'Main freight', subtotal: { amount: total, currency: 'USD' }, charges: [{ description: 'Ocean freight 20GP', basis: 'per_container', quantity: 1, rate: { amount: total, currency: 'USD' }, amount: { amount: total, currency: 'USD' } }] }] }],
  } });

  test('the quotation comes back signed; wrong secrets, unknown addresses and other forwarders’ enquiries are refused', async () => {
    expect((await fromQuayly('freight_quotation.sent', quotation('QT-1'), { secret: 'whsec_wrong_secret_000000000000' })).body.code).toBe('BAD_SIGNATURE');
    expect((await fromQuayly('freight_quotation.sent', quotation('QT-1'), { address: fwd.inboundAddress.replace(/[^/]+$/, 'unknown_token_abcdefgh') })).status).toBe(404);
    expect((await fromQuayly('freight_quotation.sent', { freightQuotation: { enquiryId } })).body.code).toBe('BAD_EVENT_DATA');
    const first = await fromQuayly('freight_quotation.sent', quotation('QT-1', '1400.00'), { delivery: 'qyd_1' });
    expect(first.body.result).toBe('quotation received');
    expect((await fromQuayly('freight_quotation.sent', quotation('QT-1', '1400.00'), { delivery: 'qyd_1' })).body.result).toBe('already applied');
    // a revision replaces it
    const rev = await fromQuayly('freight_quotation.sent', quotation('QT-1-R1'));
    expect(rev.body.result).toBe('quotation received');
    quotationId = rev.body.id;
    const admin = await login('admin@acme.test');
    const d = (await admin.get(`/api/freight/enquiries/${enquiryId}`)).body;
    expect(d.enquiry.status).toBe('QUOTED');
    expect(d.quotations.map((q: any) => [q.number, q.status])).toEqual([['QT-1-R1', 'RECEIVED'], ['QT-1', 'SUPERSEDED']]);
    expect((await admin.agent.get(`/api/freight/files/quotation/${quotationId}`)).status).toBe(200);
    expect((await lastMail('admin@acme.test'))?.subject).toContain('Freight quotation from Harbour Freight');
    // the other forwarder can't answer Harbour Freight's enquiry
    const otherAddr = (await admin.get('/api/admin/forwarders')).body.forwarders.find((f: any) => f.name === 'Other Forwarder');
    const otherSecret = (await admin.post(`/api/admin/forwarders/${otherAddr.id}/secret`)).body.inboundSecret;
    expect((await fromQuayly('freight_quotation.sent', quotation('QT-X'), { address: otherAddr.inboundAddress, secret: otherSecret })).body.result).toBe('no such enquiry');
  });

  test('the buyer accepts an option: the forwarder is told, the enquiry is ACCEPTED', async () => {
    const admin = await login('admin@acme.test');
    expect((await admin.post(`/api/freight/quotations/${quotationId}/accept`, { option: 3 })).status).toBe(400);
    const before = got.length;
    const r = await admin.post(`/api/freight/quotations/${quotationId}/accept`, { option: 0, note: 'Go ahead' });
    expect(r.status).toBe(200);
    expect(r.body.enquiry.status).toBe('ACCEPTED');
    const ev = got.slice(before);
    expect(ev.map((g) => g.event)).toEqual(['freight_quotation.accepted']);
    expect(ev[0].body.data.freightQuotation).toMatchObject({ enquiryId, number: 'QT-1-R1', option: 0, note: 'Go ahead' });
    expect((await admin.post(`/api/freight/quotations/${quotationId}/accept`, { option: 0 })).status).toBe(409);
    expect((await fromQuayly('freight_quotation.sent', quotation('QT-1-R2'))).body.result).toBe('enquiry is accepted');
  });

  test('BL / AWB lands on the order and its shipment notice', async () => {
    const s = await supplier();
    const asn = await s.post(`/api/vendor/collab/orders/${poId}/shipments`, { shipDate: new Date().toISOString().slice(0, 10), carrier: 'Maersk', lines: [{ lineId: lineIds[0], quantity: 12 }] });
    expect(asn.status).toBe(201);
    const td = { transportDocument: { kind: 'BL', number: 'MAEU123456789', final: true, carrier: 'Maersk', vessel: 'Maersk Kolkata', voyage: '452W', flightNo: null, portOfLoading: 'CNNGB', portOfDischarge: 'INMAA',
      etd: '2027-01-08', eta: '2027-01-26', containerNos: ['MSKU1234565'], jobRef: 'JOB-2026-0007', enquiryId, purchaseOrders: [{ poErpId: 'FRT-1', poNumber: 'PO-FRT-1' }], document: { fileName: 'bl.pdf', contentType: 'application/pdf', base64: pdf.toString('base64') } } };
    const r = await fromQuayly('transport_document.issued', td);
    expect(r.body).toMatchObject({ result: 'transport document received', orders: 1, shipmentNotices: 1 });
    expect((await fromQuayly('transport_document.issued', { transportDocument: { ...td.transportDocument, eta: '2027-01-28' } })).body.result).toBe('transport document updated');
    const admin = await login('admin@acme.test');
    const o = (await admin.get(`/api/freight/orders/${poId}`)).body;
    expect(o.transportDocuments).toHaveLength(1);
    expect(o.transportDocuments[0]).toMatchObject({ number: 'MAEU123456789', eta: '2027-01-28', shipmentIds: [asn.body.id] });
    expect(o.enquiries[0].status).toBe('ACCEPTED');
    expect((await lastMail('admin@acme.test'))?.subject).toBe('BL MAEU123456789 for PO-FRT-1');
  });

  test('the freight invoice is kept, and filed as a draft for AP once Invoices is on', async () => {
    const inv = (number: string) => ({ freightInvoice: { number, invoiceDate: '2027-01-10', dueDate: '2027-02-09', total: { amount: '1320.00', currency: 'USD' }, jobRef: 'JOB-2026-0007', enquiryId,
      transportDocumentNumber: 'MAEU123456789', purchaseOrders: [{ poErpId: 'FRT-1', poNumber: 'PO-FRT-1' }], document: { fileName: 'HF-041.pdf', contentType: 'application/pdf', base64: pdf.toString('base64') } } });
    const off = await fromQuayly('freight_invoice.issued', inv('HF/26-27/041'));
    expect(off.body.result).toMatch(/not filed: The Invoices add-on is off/);
    expect((await fromQuayly('freight_invoice.issued', inv('HF/26-27/041'))).body.result).toBe('already received');
    const was = (await db.query.tenants.findFirst({ where: eq(schema.tenants.id, acme.id) }))!;
    await db.update(schema.tenants).set({ limits: { ...was.limits, features: { ...(was.limits as any).features, invoices: true } } }).where(eq(schema.tenants.id, acme.id));
    try {
      const admin = await login('admin@acme.test');
      expect((await admin.put('/api/admin/invoices', { enabled: true, bases: { po: true, contract: true, nonPo: true } })).status).toBe(200);
      const on = await fromQuayly('freight_invoice.issued', inv('HF/26-27/042'));
      expect(on.body.result).toBe('filed as a draft invoice');
      const fi = (await db.query.freightInvoices.findFirst({ where: and(eq(schema.freightInvoices.tenantId, acme.id), eq(schema.freightInvoices.number, 'HF/26-27/042')) }))!;
      const draft = (await db.query.supplierInvoices.findFirst({ where: eq(schema.supplierInvoices.id, fi.supplierInvoiceId!) }))!;
      expect(draft).toMatchObject({ status: 'DRAFT', source: 'FORWARDER', partyId, invoiceNumber: 'HF/26-27/042', currency: 'USD', total: '1320.0000', dueDate: '2027-02-09' });
      expect(draft.description).toContain('PO PO-FRT-1');
      expect(draft.file?.mimeType).toBe('application/pdf');
    } finally {
      await db.update(schema.tenants).set({ limits: was.limits, settings: was.settings }).where(eq(schema.tenants.id, acme.id));
    }
  });

  test('the buyer can cancel an open enquiry; the forwarder is told; a used forwarder can’t be deleted', async () => {
    const admin = await login('admin@acme.test');
    const d = (await admin.get(`/api/freight/enquiries/draft?poIds=${poId}`)).body.draft;
    const e = (await admin.post('/api/freight/enquiries', { ...d, forwarderId: fwd.id, mode: 'AIR', destination: { name: 'Chennai plant' } })).body.enquiry;
    const before = got.length;
    expect((await admin.post(`/api/freight/enquiries/${e.id}/cancel`, { reason: 'Supplier will ship CIF' })).body.enquiry.status).toBe('CANCELLED');
    expect(got.slice(before).map((g) => g.event)).toEqual(['freight_enquiry.cancelled']);
    expect((await admin.del(`/api/admin/forwarders/${fwd.id}`)).status).toBe(409);
    expect((await admin.get('/api/freight/enquiries')).body.rows.map((r: any) => r.status)).toEqual(expect.arrayContaining(['CANCELLED', 'ACCEPTED']));
  });
});
