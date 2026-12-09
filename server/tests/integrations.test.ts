import { describe, expect, test, vi, afterEach } from 'vitest';
import { desc, eq } from 'drizzle-orm';
import { client, login, lastLinkTo, tokenOf } from './helpers.js';
import { db, schema } from '../src/lib/db.js';
import { sendMail, setEmailDriver, renderEmail } from '../src/integrations/email/index.js';
import { testDriver, sendgridDriver, resendDriver } from '../src/integrations/email/drivers.js';
import { msg91Driver, twilioDriver, normaliseMobile, testSmsDriver } from '../src/integrations/sms/drivers.js';
import { setSmsDriver } from '../src/integrations/sms/index.js';
import { sniffType, pdfLooksActive } from '../src/integrations/storage/scan.js';
import { safeKey } from '../src/integrations/storage/drivers.js';
import { nameMatch } from '../src/integrations/kyc/nameMatch.js';
import { surepassChecks as surepassKyc } from '../src/countries/in/surepass.js';
import { setKycProvider } from '../src/integrations/kyc/index.js';
import { indiaMockChecks as mockKyc } from '../src/countries/in/mockChecks.js';
import { anthropicExtractor, mockExtractor } from '../src/integrations/ai/extractors.js';
import { setExtractor } from '../src/integrations/ai/index.js';
import { readableDocuments } from '../src/countries/registry.js';

const EXTRACTABLE = readableDocuments();
import { gstinCheckChar } from '../src/lib/validators.js';

const jsonResponse = (status: number, body: unknown, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } });
const PDF = '%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF';

afterEach(() => { setEmailDriver(testDriver); setSmsDriver(testSmsDriver); setKycProvider(mockKyc); setExtractor(mockExtractor); });

async function newVendor(name: string, email: string) {
  const admin = await login('admin@acme.test');
  const r = await admin.post('/api/staff/vendors', { name, vendorType: 'DOMESTIC', contactFirstName: 'Int', contactLastName: 'Test', contactEmail: email, contactMobile: '9811122233' });
  const token = tokenOf((await lastLinkTo(email))!);
  const v = client();
  const { devOtp } = (await v.post('/api/vendor-auth/request-otp', { token })).body;
  await v.post('/api/vendor-auth/verify-otp', { token, code: devOtp });
  await v.post('/api/vendor/consent', { version: (await v.get('/api/vendor')).body.privacy.version });
  return { admin, v, id: r.body.vendor.id as string, token };
}

describe('email', () => {
  test('test mode only records; a live driver sends branded HTML and marks SENT; failures are recorded', async () => {
    await sendMail({ tenantId: null, to: 'a@b.test', subject: 'Hi', body: 'Body' });
    const t = await db.query.emailOutbox.findFirst({ where: eq(schema.emailOutbox.to, 'a@b.test') });
    expect(t?.status).toBe('TEST');

    const sent: any[] = [];
    setEmailDriver({ name: 'fake', live: true, async send(m) { sent.push(m); return { id: 'msg-1' }; } });
    const acme = await db.query.tenants.findFirst({ where: eq(schema.tenants.slug, 'acme') });
    await sendMail({ tenantId: acme!.id, to: 'live@b.test', subject: 'Invite', body: 'Line one\n\nLine two', link: 'http://app.test/onboard/abc' });
    const row = await db.query.emailOutbox.findFirst({ where: eq(schema.emailOutbox.to, 'live@b.test') });
    expect(row).toMatchObject({ status: 'SENT', providerMessageId: 'msg-1', attempts: 1 });
    expect(sent[0].from).toContain('Acme Industries Ltd via');
    expect(sent[0].html).toContain('Open the supplier portal');
    expect(sent[0].html).toContain('#1f2758');
    expect(sent[0].html).toContain('Integratatech.ai Pvt Ltd');
    expect(sent[0].text).toContain('http://app.test/onboard/abc');

    setEmailDriver({ name: 'fake', live: true, async send() { throw new Error('SMTP 550 mailbox unavailable'); } });
    await sendMail({ tenantId: acme!.id, to: 'bounce@b.test', subject: 'X', body: 'Y' });
    const failed = await db.query.emailOutbox.findFirst({ where: eq(schema.emailOutbox.to, 'bounce@b.test') });
    expect(failed).toMatchObject({ status: 'FAILED' });
    expect(failed!.error).toContain('550');
  });

  test('HTML escapes user content', () => {
    const { html } = renderEmail({ subject: 's', body: '<script>alert(1)</script>', tenantName: 'A&B' });
    expect(html).not.toContain('<script>');
    expect(html).toContain('A&amp;B');
  });

  test('SendGrid request shape', async () => {
    const f = vi.fn(async () => new Response(null, { status: 202, headers: { 'x-message-id': 'sg-1' } }));
    const r = await sendgridDriver({ apiKey: 'SG.x' }, f as any).send({ to: 'x@y.test', from: 'Acme <no-reply@acme.test>', subject: 'S', html: '<p>h</p>', text: 't' });
    expect(r.id).toBe('sg-1');
    const [url, init] = f.mock.calls[0] as any;
    expect(url).toBe('https://api.sendgrid.com/v3/mail/send');
    expect(init.headers.Authorization).toBe('Bearer SG.x');
    const body = JSON.parse(init.body);
    expect(body.from).toEqual({ name: 'Acme', email: 'no-reply@acme.test' });
    expect(body.tracking_settings.click_tracking.enable).toBe(false);
  });

  test('Resend request shape and errors', async () => {
    const f = vi.fn(async () => jsonResponse(200, { id: 're-1' }));
    const r = await resendDriver({ apiKey: 're_x' }, f as any).send({ to: 'x@y.test', from: 'VendorGate <no-reply@acme.test>', replyTo: 'help@acme.test', subject: 'S', html: '<p>h</p>', text: 't' });
    expect(r.id).toBe('re-1');
    const [url, init] = f.mock.calls[0] as any;
    expect(url).toBe('https://api.resend.com/emails');
    expect(init.headers.Authorization).toBe('Bearer re_x');
    expect(JSON.parse(init.body)).toMatchObject({ from: 'VendorGate <no-reply@acme.test>', to: ['x@y.test'], reply_to: 'help@acme.test', subject: 'S' });
    const bad = vi.fn(async () => jsonResponse(403, { name: 'validation_error', message: 'The integratatech.ai domain is not verified.' }));
    await expect(resendDriver({ apiKey: 're_x' }, bad as any).send({ to: 'x@y.test', from: 'a@b.test', subject: 'S', html: '', text: '' })).rejects.toThrow(/Resend 403: The integratatech.ai domain is not verified/);
  });
});

describe('sms', () => {
  test('number normalisation', () => {
    expect(normaliseMobile('98765 43210')).toBe('919876543210');
    expect(normaliseMobile('+49 40 320800')).toBe('4940320800');
    expect(normaliseMobile('09876543210')).toBe('919876543210');
  });
  test('MSG91 flow + Twilio request shapes', async () => {
    const f = vi.fn(async () => jsonResponse(200, { type: 'success', message: 'req-9' }));
    await msg91Driver({ authKey: 'k', templates: { otp: 'tpl-1' } }, f as any).send({ to: '919876543210', body: 'x', vars: { otp: '123456' }, purpose: 'otp' });
    const [u, i] = f.mock.calls[0] as any;
    expect(u).toBe('https://control.msg91.com/api/v5/flow');
    expect(JSON.parse(i.body)).toMatchObject({ template_id: 'tpl-1', recipients: [{ mobiles: '919876543210', otp: '123456' }] });
    await expect(msg91Driver({ authKey: 'k', templates: {} }, f as any).send({ to: '1', body: '', purpose: 'otp' })).rejects.toThrow(/template/);

    const t = vi.fn(async () => jsonResponse(201, { sid: 'SM1' }));
    const r = await twilioDriver({ sid: 'AC1', token: 'tok', from: '+15550001111' }, t as any).send({ to: '4940320800', body: 'hello', purpose: 'otp' });
    expect(r.id).toBe('SM1');
    const [tu, ti] = t.mock.calls[0] as any;
    expect(tu).toContain('/Accounts/AC1/Messages.json');
    expect(String(ti.body)).toContain('To=%2B4940320800');
  });
  test('workspace OTP channel "both" sends email and SMS', async () => {
    const admin = await login('admin@acme.test');
    await admin.patch('/api/admin/tenant', { settings: { vendorOtpChannel: 'both' } });
    const { v, token } = await newVendor('Sms Channel Co', 'sms@chan.test');
    const r = await v.post('/api/vendor-auth/request-otp', { token });
    expect(r.body.sentTo).toMatch(/•••.*and ••••••2233/);
    const sms = await db.query.smsLog.findFirst({ orderBy: desc(schema.smsLog.createdAt) });
    expect(sms).toMatchObject({ to: '919811122233', purpose: 'otp', status: 'TEST' });
    await admin.patch('/api/admin/tenant', { settings: { vendorOtpChannel: 'email' } });
  });
});

describe('uploads and storage', () => {
  test('storage is the kit’s, with VendorGate’s defaults: PDF / PNG / JPG only, Word only where a caller allows it', async () => {
    const { storeUpload, storageStatus } = await import('../src/integrations/storage/index.js');
    const { DOCX } = await import('../src/integrations/storage/scan.js');
    expect(storageStatus()).toMatchObject({ driver: 'local', scan: 'none' });
    const webp = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBPVP8 '), Buffer.alloc(16)]);
    await expect(storeUpload('t-kit', 'v-kit', { buffer: webp, originalname: 'photo.webp' })).rejects.toThrow('Only real PDF, PNG or JPG files are accepted');
    const head = Buffer.alloc(30); head.writeUInt32LE(0x04034b50, 0);
    const docx = { buffer: Buffer.concat([head, Buffer.from('word/document.xml'), Buffer.alloc(32)]), originalname: '../draft.docx' };
    await expect(storeUpload('t-kit', 'v-kit', docx)).rejects.toThrow('Only real PDF, PNG or JPG files are accepted');
    const stored = await storeUpload('t-kit', 'contracts/1', docx, { types: ['application/pdf', DOCX] });
    expect(stored).toMatchObject({ storageDriver: 'local', mimeType: DOCX, fileName: 'draft.docx', scanStatus: 'SKIPPED' });
    expect(stored.storagePath).toMatch(/^t-kit\/contracts\/1\/[0-9a-f-]{36}\.docx$/);
  });

  test('file type is checked from content, active PDFs rejected, keys are tenant-scoped', async () => {
    expect(sniffType(Buffer.from(PDF))).toBe('application/pdf');
    expect(sniffType(Buffer.from('MZ\x90\x00'))).toBeNull();
    expect(pdfLooksActive(Buffer.from('%PDF-1.4 /OpenAction << /JS (app.alert(1)) >>'))).toBe(true);
    expect(() => safeKey('../etc/passwd')).toThrow();
    expect(() => safeKey('/abs/key')).toThrow();

    const { v, id } = await newVendor('Upload Rules Co', 'up@rules.test');
    const disguised = await v.upload('/api/vendor/documents', 'PAN_CARD', 'MZ this is an exe', 'pan.pdf', 'application/pdf');
    expect(disguised.status).toBe(400);
    expect(disguised.body.error).toMatch(/contents/);
    const active = await v.upload('/api/vendor/documents', 'PAN_CARD', '%PDF-1.4\n/OpenAction << /JS (x) >> /JavaScript', 'pan.pdf');
    expect(active.status).toBe(400);
    const ok = await v.upload('/api/vendor/documents', 'PAN_CARD', PDF, '../../evil name?.pdf');
    expect(ok.status).toBe(201);
    expect(ok.body.storagePath).toBeUndefined();
    const doc = await db.query.documents.findFirst({ where: eq(schema.documents.id, ok.body.id) });
    expect(doc!.storagePath.startsWith(`${doc!.tenantId}/${id}/`)).toBe(true);
    expect(doc!.fileName).not.toContain('/');
    expect(doc!.sha256).toHaveLength(64);
    const dl = await v.get(`/api/documents/${ok.body.id}`);
    expect(dl.status).toBe(200);
    expect(dl.headers['content-type']).toContain('application/pdf');
    expect(dl.headers['content-security-policy']).toContain('sandbox');
  });
});

describe('KYC verification', () => {
  test('name matching ignores suffixes and order', () => {
    expect(nameMatch('M/s Precision Valves Pvt. Ltd.', 'PRECISION VALVES PRIVATE LIMITED')).toBe(100);
    expect(nameMatch('Kaveri Steel Traders', 'Steel Traders Kaveri')).toBe(100);
    expect(nameMatch('Kaveri Steel Traders', 'Ganga Textiles')!).toBeLessThan(40);
  });

  test('checks are masked, cached, limited, and re-runnable by reviewers', async () => {
    const { v, id } = await newVendor('Kyc Flow Industries Pvt Ltd', 'kyc@flow.test');
    const bad = (await v.post('/api/vendor/verify/pan', { pan: 'NOTAPAN' })).body;
    expect(bad.status).toBe('INVALID_FORMAT');
    const g = `27AAKCK1234M1Z`; const gstin = g + gstinCheckChar(g);
    const first = (await v.post('/api/vendor/verify/gstin', { gstin })).body;
    expect(first).toMatchObject({ status: 'VERIFIED', test: true, nameMatch: 100 });
    expect(first.inputMasked).toMatch(/^27AA•+1Z.$/);
    const rows = await db.select().from(schema.verifications).where(eq(schema.verifications.vendorId, id));
    expect(JSON.stringify(rows)).not.toContain(gstin); // full identifier never stored
    await v.post('/api/vendor/verify/gstin', { gstin });
    expect((await db.select().from(schema.verifications).where(eq(schema.verifications.vendorId, id))).filter((r) => r.kind === 'gstin')).toHaveLength(1); // cached

    // reviewer re-run uses the vendor's saved answer
    await v.put('/api/vendor/profile/tax', { hasGst: 'Yes', gstin, pan: 'AAKCK1234M' });
    const tax = await login('tax@acme.test');
    expect((await tax.post(`/api/staff/vendors/${id}/verify/pan`)).body.status).toBe('VERIFIED');
    const detail = (await tax.get(`/api/staff/vendors/${id}`)).body;
    expect(detail.checks.map((c: any) => c.kind).sort()).toEqual(['gstin', 'pan']);
  });

  test('Surepass adapter parsing', async () => {
    const f = vi.fn(async (url: string) => url.includes('gstin')
      ? jsonResponse(200, { success: true, data: { legal_name: 'ACME LTD', gstin_status: 'Active', taxpayer_type: 'Regular' } })
      : url.includes('bank') ? jsonResponse(200, { success: true, data: { account_exists: false } })
      : jsonResponse(422, { success: false, message: 'Invalid PAN' }));
    const p = surepassKyc({ baseUrl: 'https://sandbox.example/api/v1/', token: 't', paths: { gstin: '/corporate/gstin', pan: '/pan/pan', bank: '/bank-verification/', cin: '/corporate/company-details' } }, f as any);
    expect(await p.check('gstin', { gstin: 'X' }, { legalName: 'Acme' })).toMatchObject({ status: 'VERIFIED', nameOnRecord: 'ACME LTD', data: { gstStatus: 'Active' } });
    expect((await p.check('bank', { accountNumber: '1', ifsc: 'X' }, { legalName: 'A' })).status).toBe('NOT_FOUND');
    expect(await p.check('pan', { pan: 'X' }, { legalName: 'A' })).toMatchObject({ status: 'NOT_FOUND', message: 'Invalid PAN' });
    expect((f.mock.calls[0] as any)[0]).toBe('https://sandbox.example/api/v1/corporate/gstin');
  });
});

describe('AI document reading', () => {
  test('mock extraction runs on upload and suggestions can be applied', async () => {
    const { v } = await newVendor('Ai Apply Co', 'ai@apply.test');
    await v.put('/api/vendor/profile/bank', { accountHolderName: 'Ai Apply Co', accountNumber: '123456789012', ifsc: 'HDFC0001234' });
    await v.upload('/api/vendor/documents', 'CANCELLED_CHEQUE', PDF);
    const me = (await v.get('/api/vendor')).body;
    const ex = me.extractions[0];
    expect(ex).toMatchObject({ status: 'DONE', test: true });
    expect(ex.suggestions.find((s: any) => s.fieldId === 'bank.ifsc')).toMatchObject({ state: 'match' });
  });

  test('Claude extractor: structured output, invalid identifiers dropped, PAN derived, wrong document flagged', async () => {
    const g = `29AABCT1234F1Z`; const gstin = g + gstinCheckChar(g);
    const create = vi.fn(async () => ({ content: [{ type: 'tool_use', id: 't', name: 'record_document', input: {
      documentType: 'GST_CERT', values: { gstin, legalName: 'TEST TRADERS PRIVATE LIMITED', address: '12 MG Road' }, confidence: { gstin: 0.97, legalName: 0.9, address: 0.8 }, notes: '' } }] }));
    setExtractor(anthropicExtractor({ apiKey: 'x', model: 'claude-sonnet-5-5' }, { messages: { create } } as any));
    const admin = await login('admin@acme.test');
    await admin.patch('/api/admin/tenant', { settings: { aiExtraction: true } });
    const { v } = await newVendor('Test Traders Pvt Ltd', 'ai@claude.test');
    await v.upload('/api/vendor/documents', 'GST_CERT', PDF);
    const call = (create.mock.calls[0] as any)[0];
    expect(call.model).toBe('claude-sonnet-5-5');
    expect(call.tool_choice).toEqual({ type: 'tool', name: 'record_document' });
    expect(call.messages[0].content[0]).toMatchObject({ type: 'document', source: { media_type: 'application/pdf' } });
    const ex = (await v.get('/api/vendor')).body.extractions[0];
    const byId = Object.fromEntries(ex.suggestions.map((s: any) => [s.fieldId, s]));
    expect(byId['tax.gstin'].value).toBe(gstin);
    expect(byId['tax.pan'].value).toBe('AABCT1234F');
    expect(byId['basic.vendorName']).toMatchObject({ state: 'differs', current: 'Test Traders Pvt Ltd' });

    const applied = (await v.post(`/api/vendor/extractions/${ex.id}/apply`, { fieldIds: ['tax.gstin', 'tax.pan', 'basic.address'] })).body;
    expect(applied.applied.sort()).toEqual(['basic.address', 'tax.gstin', 'tax.pan']);
    expect(applied.profile.tax.gstin).toBe(gstin);

    // garbage identifier is dropped, wrong document type flagged
    create.mockResolvedValueOnce({ content: [{ type: 'tool_use', id: 't', name: 'record_document', input: { documentType: 'PAN_CARD', values: { gstin: '29AABCT1234F1ZZ' }, confidence: { gstin: 0.4 } } }] } as any);
    await v.upload('/api/vendor/documents', 'GST_CERT', PDF);
    const latest = (await v.get('/api/vendor')).body.extractions[0];
    expect(latest.suggestions).toHaveLength(0);
    expect(latest.summary).toMatch(/pan card/i);

    // workspace switched off → documents are not sent to the AI
    await admin.patch('/api/admin/tenant', { settings: { aiExtraction: false } });
    const before = create.mock.calls.length;
    await v.upload('/api/vendor/documents', 'GST_CERT', PDF);
    expect(create.mock.calls.length).toBe(before);
    expect((await v.get('/api/vendor')).body.extractions[0].status).toBe('SKIPPED');
  });

  test('automatic data entry fills empty fields from documents, never over typed values or bank details', async () => {
    const g = `29AABCA1234F1Z`; const gstin = g + gstinCheckChar(g);
    const create = vi.fn(async () => ({ content: [{ type: 'tool_use', id: 't', name: 'record_document', input: {
      documentType: 'GST_CERT', values: { gstin, legalName: 'AUTO FILL TRADERS PRIVATE LIMITED', address: '7 Residency Road', registrationType: 'Regular', constitution: 'Private Limited Company' }, confidence: { gstin: 0.97, legalName: 0.95, address: 0.6, registrationType: 0.95, constitution: 0.95 }, notes: '' } }] }));
    setExtractor(anthropicExtractor({ apiKey: 'x', model: 'claude-sonnet-5-5' }, { messages: { create } } as any));
    const admin = await login('admin@acme.test');
    await admin.patch('/api/admin/tenant', { settings: { aiExtraction: true, dataEntry: 'automatic' } });
    expect((await admin.get('/api/admin/integrations')).body.ai.dataEntry).toBe('automatic');
    const { v } = await newVendor('Auto Fill Traders', 'auto@fill.test');
    const before = (await v.get('/api/vendor')).body;
    expect(before.dataEntry).toBe('automatic');
    // Documents first: documents that depend on unanswered questions are offered "if it applies"…
    const gstReq = before.docRequirements.find((d: any) => d.type === 'GST_CERT');
    expect(gstReq).toMatchObject({ isRequired: false, appliesIf: { values: ['Yes'] } });
    expect(before.docRequirements.find((d: any) => d.type === 'MSME_CERT')?.appliesIf).toBeTruthy();
    await v.upload('/api/vendor/documents', 'GST_CERT', PDF);
    // …and uploading one answers its question.
    const after = (await v.get('/api/vendor')).body;
    expect(after.vendor.profile.tax.hasGst).toBe('Yes');
    expect(after.docRequirements.find((d: any) => d.type === 'GST_CERT')).toMatchObject({ isRequired: true });
    expect(after.docRequirements.find((d: any) => d.type === 'GST_CERT').appliesIf).toBeUndefined();
    const me = (await v.get('/api/vendor')).body;
    // GSTIN was empty and read confidently → filled; PAN derived from it is sensitive → left as a suggestion;
    // the name was typed at invitation → not overwritten; the address was read with low confidence → not filled.
    expect(me.vendor.profile.tax.gstin).toBe(gstin);
    expect(me.vendor.profile.tax.pan ?? '').toBe('');
    expect(me.vendor.profile.basic.vendorName).toBe('Auto Fill Traders');
    expect(me.vendor.profile.basic.address ?? '').toBe('');
    const byId = Object.fromEntries(me.extractions[0].suggestions.map((s: any) => [s.fieldId, s]));
    expect(byId['tax.gstin']).toMatchObject({ autoFilled: true, state: 'match' });
    expect(byId['tax.pan']).toMatchObject({ autoFilled: false, sensitive: true, state: 'empty' });
    expect(byId['basic.vendorName']).toMatchObject({ autoFilled: false, state: 'differs' });
    const log = (await admin.get('/api/admin/audit')).body.rows.find((r: any) => r.action === 'AI_VALUES_AUTOFILLED');
    expect(log).toMatchObject({ actor: 'AI (from document)' });
    expect(log.detail.fields.split(', ').sort()).toEqual(['basic.entityType', 'basic.region', 'tax.gstClassification', 'tax.gstin']);
    expect(me.vendor.profile.tax.gstClassification).toBe('Regular');
    expect(me.vendor.profile.basic.entityType).toBe('Company (Pvt / Public Ltd)');
    expect(me.vendor.profile.basic.region).toBe('Karnataka');

    // Assisted mode: nothing is filled in, only suggested.
    await admin.patch('/api/admin/tenant', { settings: { dataEntry: 'assisted' } });
    const b = await newVendor('Assisted Traders', 'assisted@fill.test');
    await b.v.upload('/api/vendor/documents', 'GST_CERT', PDF);
    const me2 = (await b.v.get('/api/vendor')).body;
    expect(me2.dataEntry).toBe('assisted');
    expect(me2.docRequirements.find((d: any) => d.type === 'MSME_CERT')).toBeUndefined();
    expect(me2.vendor.profile.tax?.gstin ?? '').toBe('');
    await admin.patch('/api/admin/tenant', { settings: { aiExtraction: false } });
    expect((await b.v.get('/api/vendor')).body.dataEntry).toBe('manual');
  });

  test('incorporation certificate: CIN implies entity type, state and year; Udyam number answers the MSME question', async () => {
    const values: Record<string, any> = {
      INCORPORATION_CERT: { cin: 'U62099TN2026PTC197777', legalName: 'INTEGRATATECH.AI PRIVATE LIMITED', pan: 'AAJCI1277P', tan: 'CHEI13518B', address: '4/384, Ram Garden, Anna Salai, Palavakkam', city: 'Kanchipuram', pinCode: '600 041', state: 'Tamil Nadu' },
      MSME_CERT: { udyamNumber: 'UDYAM-TN-02-0012345', msmeCategory: 'Micro' },
    };
    let current = 'INCORPORATION_CERT';
    const create = vi.fn(async () => {
      const v = values[current];
      return { content: [{ type: 'tool_use', id: 't', name: 'record_document', input: { documentType: current, values: v, confidence: Object.fromEntries(Object.keys(v).map((k) => [k, 0.96])), notes: '' } }] };
    });
    setExtractor(anthropicExtractor({ apiKey: 'x', model: 'claude-sonnet-5-5' }, { messages: { create } } as any));
    const admin = await login('admin@acme.test');
    await admin.patch('/api/admin/tenant', { settings: { aiExtraction: true, dataEntry: 'automatic' } });
    const { v } = await newVendor('Integratatech', 'it@integratatech.test');
    await v.upload('/api/vendor/documents', 'INCORPORATION_CERT', PDF);
    const me = (await v.get('/api/vendor')).body;
    const p = me.vendor.profile;
    expect(p.tax.cin).toBe('U62099TN2026PTC197777');
    expect(p.basic).toMatchObject({ entityType: 'Company (Pvt / Public Ltd)', region: 'Tamil Nadu', yearEstablished: '2026', vendorName: 'Integratatech', address: '4/384, Ram Garden, Anna Salai, Palavakkam', district: 'Kanchipuram', postalCode: '600041' });
    expect(p.tax.pan ?? '').toBe(''); expect(p.tax.tan ?? '').toBe('');
    const byId = Object.fromEntries(me.extractions[0].suggestions.map((x: any) => [x.fieldId, x]));
    expect(byId['tax.tan']).toMatchObject({ value: 'CHEI13518B', sensitive: true, state: 'empty' });
    expect(byId['tax.pan']).toMatchObject({ value: 'AAJCI1277P', sensitive: true });

    current = 'MSME_CERT';
    await v.upload('/api/vendor/documents', 'MSME_CERT', PDF);
    const p2 = (await v.get('/api/vendor')).body.vendor.profile;
    expect(p2.basic).toMatchObject({ udyamNumber: 'UDYAM-TN-02-0012345', msmeCategory: 'Micro', msmeRegistered: 'Yes' });
    await admin.patch('/api/admin/tenant', { settings: { aiExtraction: false } });
  });

  test('automatic mode: a document in the wrong slot is moved, read again, and only then answers questions', async () => {
    const calls: string[] = [];
    setExtractor({ name: 'anthropic', live: true, async extract({ expected }: any) {
      calls.push(expected.type);
      // Whatever slot it was put in, this file is a certificate of incorporation.
      return expected.type === 'INCORPORATION_CERT'
        ? { documentType: 'INCORPORATION_CERT', values: { cin: 'U62099TN2026PTC197777', pan: 'AAJCI1277P' }, confidence: { cin: 0.97, pan: 0.96 } }
        : { documentType: 'INCORPORATION_CERT', values: {}, confidence: {} };
    } } as any);
    const admin = await login('admin@acme.test');
    await admin.patch('/api/admin/tenant', { settings: { aiExtraction: true, dataEntry: 'automatic' } });
    const { v } = await newVendor('Wrong Slot Co', 'wrong@slot.test');
    await v.upload('/api/vendor/documents', 'GST_CERT', PDF);
    const me = (await v.get('/api/vendor')).body;
    expect(calls).toEqual(['GST_CERT', 'INCORPORATION_CERT']);
    expect(me.vendor.documents.map((d: any) => d.docType)).toEqual(['INCORPORATION_CERT']);
    // Not a GST certificate, so "Do you hold a GST number?" stays unanswered.
    expect(me.vendor.profile.tax?.hasGst ?? '').toBe('');
    expect(me.vendor.profile.tax.cin).toBe('U62099TN2026PTC197777');
    expect(me.vendor.profile.basic.entityType).toBe('Company (Pvt / Public Ltd)');
    const log = (await admin.get('/api/admin/audit')).body.rows.find((r: any) => r.action === 'DOCUMENT_REFILED');
    expect(log.detail).toEqual({ from: 'GST_CERT', to: 'INCORPORATION_CERT' });
    await admin.patch('/api/admin/tenant', { settings: { aiExtraction: false } });
  });

  test('models that reject a forced tool_choice are asked again with tool_choice auto', async () => {
    const rejection = Object.assign(new Error('400 {"type":"error","error":{"type":"invalid_request_error","message":"tool_choice: type \\"tool\\" and \\"any\\" are not supported for this model."}}'), { status: 400 });
    const create = vi.fn(async (args: any) => {
      if (args.tool_choice.type !== 'auto') throw rejection;
      return { content: [{ type: 'thinking', thinking: '…' }, { type: 'tool_use', id: 't', name: 'record_document', input: { documentType: 'PAN_CARD', values: { pan: 'AAJCI1277P' }, confidence: { pan: 0.97 } } }] };
    });
    const ex = anthropicExtractor({ apiKey: 'x', model: 'model-without-forced-tools' }, { messages: { create } } as any);
    const out = await ex.extract({ bytes: Buffer.from('x'), mimeType: 'application/pdf', expected: { type: 'PAN_CARD', ...EXTRACTABLE.PAN_CARD }, hints: {} });
    expect(out).toMatchObject({ documentType: 'PAN_CARD', values: { pan: 'AAJCI1277P' } });
    expect(create).toHaveBeenCalledTimes(2);
    expect((create.mock.calls[1] as any)[0].system).toMatch(/Always answer by calling the record_document tool/);
    // Remembered for the model: the next call goes straight to tool_choice auto.
    await ex.extract({ bytes: Buffer.from('x'), mimeType: 'application/pdf', expected: { type: 'PAN_CARD', ...EXTRACTABLE.PAN_CARD }, hints: {} });
    expect(create).toHaveBeenCalledTimes(3);
  });

  test('financial statements fill the risk tab; turnover and net worth wait for the supplier', async () => {
    setExtractor({ name: 'anthropic', live: true, async extract() {
      return { documentType: 'FINANCIALS', values: { periodEnd: '2026-03-31', financialYear: '2025-26', currency: 'Rs.', turnover: '12,50,00,000', netWorth: '(1,200)', audited: 'Yes' },
        confidence: { periodEnd: 0.95, financialYear: 0.95, currency: 0.95, turnover: 0.93, netWorth: 0.9, audited: 0.95 } };
    } } as any);
    const admin = await login('admin@acme.test');
    await admin.patch('/api/admin/tenant', { settings: { aiExtraction: true, dataEntry: 'automatic' } });
    const { v } = await newVendor('Fin Co', 'fin@co.test');
    expect((await v.upload('/api/vendor/documents', 'FINANCIALS', PDF).field('expiresOn', '2027-09-30')).status).toBe(201);
    const me = (await v.get('/api/vendor')).body;
    expect(me.vendor.profile.risk).toMatchObject({ fiscalYearEnd: 'March', turnoverYear: 'FY 2025-26', currency: 'INR', sourceOfInfo: 'Audited financial statements' });
    expect(me.vendor.profile.risk.annualTurnover ?? '').toBe('');
    const byId = Object.fromEntries(me.extractions[0].suggestions.map((x: any) => [x.fieldId, x]));
    expect(byId['risk.annualTurnover']).toMatchObject({ value: '125000000', state: 'empty' });
    expect(byId['risk.netWorth']).toMatchObject({ value: '-1200', state: 'empty' });
    // "Use this" applies a confirmed amount.
    await v.post(`/api/vendor/extractions/${me.extractions[0].id}/apply`, { fieldIds: ['risk.annualTurnover'] });
    expect(String((await v.get('/api/vendor')).body.vendor.profile.risk.annualTurnover)).toBe('125000000');
    await admin.patch('/api/admin/tenant', { settings: { aiExtraction: false } });
  });

  test('a document ruled out by a "No" is still offered, and uploading it changes the answer', async () => {
    setExtractor({ name: 'anthropic', live: true, async extract() {
      return { documentType: 'MSME_CERT', values: { udyamNumber: 'UDYAM-TN-02-0012345', msmeCategory: 'Micro' }, confidence: { udyamNumber: 0.97, msmeCategory: 0.95 } };
    } } as any);
    const admin = await login('admin@acme.test');
    await admin.patch('/api/admin/tenant', { settings: { aiExtraction: true, dataEntry: 'automatic' } });
    const { v } = await newVendor('Said No Co', 'saidno@co.test');
    const basic = (await v.get('/api/vendor')).body.vendor.profile.basic;
    await v.put('/api/vendor/profile/basic', { ...basic, msmeRegistered: 'No' });
    const msme = (await v.get('/api/vendor')).body.docRequirements.find((d: any) => d.type === 'MSME_CERT');
    expect(msme).toMatchObject({ isRequired: false, notNeeded: { answer: 'No', values: ['Yes'] } });
    await v.upload('/api/vendor/documents', 'MSME_CERT', PDF);
    const me = (await v.get('/api/vendor')).body;
    expect(me.vendor.profile.basic).toMatchObject({ msmeRegistered: 'Yes', udyamNumber: 'UDYAM-TN-02-0012345', msmeCategory: 'Micro' });
    expect(me.docRequirements.find((d: any) => d.type === 'MSME_CERT')).toMatchObject({ isRequired: true });
    await admin.patch('/api/admin/tenant', { settings: { aiExtraction: false } });
  });

  test('each pack’s readable documents only target fields that exist in that pack’s template', async () => {
    const { PACKS } = await import('../src/countries/registry.js');
    for (const p of PACKS.filter((x) => x.template && x.documents)) {
      const t = p.template!();
      const ids = new Set(t.sections.flatMap((s) => s.groups.flatMap((g) => g.fields.map((f) => `${s.key}.${f.key}`))));
      for (const spec of Object.values(p.documents!)) for (const k of spec.keys) expect(ids.has(k.target), `${p.code} ${k.target}`).toBe(true);
    }
    expect(Object.keys(EXTRACTABLE).length).toBeGreaterThan(5);
  });
});

describe('integrations admin', () => {
  test('status shows test modes; test email lands in the outbox', async () => {
    const admin = await login('admin@acme.test');
    const s = (await admin.get('/api/admin/integrations')).body;
    expect(s).toMatchObject({ email: { provider: 'test', live: false }, sms: { provider: 'test' }, storage: { driver: 'local' }, kyc: { provider: 'mock' }, ai: { provider: 'mock' } });
    expect((await admin.post('/api/admin/integrations/test-email')).body.to).toBe('admin@acme.test');
    expect((await admin.post('/api/admin/integrations/test-storage')).body.ok).toBe(true);
    expect((await (await login('tax@acme.test')).get('/api/admin/integrations')).status).toBe(403);
  });
});

describe('buyer fills in for the supplier in automatic data entry', () => {
  test('documents first for the buyer too: "if it applies", answers from documents, form filled, bank details confirmed with Use', async () => {
    const g = `29AABCB4321F1Z`; const gstin = g + gstinCheckChar(g);
    let calls = 0;
    const create = vi.fn(async () => {
      const cheque = ++calls > 1; // the GST certificate is uploaded first, then the cheque
      return { content: [{ type: 'tool_use', id: 't', name: 'record_document', input: cheque
        ? { documentType: 'CANCELLED_CHEQUE', values: { accountNumber: '50100077788899', ifsc: 'HDFC0000123', bankName: 'HDFC Bank' }, confidence: { accountNumber: 0.97, ifsc: 0.97, bankName: 0.95 }, notes: '' }
        : { documentType: 'GST_CERT', values: { gstin, legalName: 'BUYER FILLED PRIVATE LIMITED', registrationType: 'Regular', constitution: 'Private Limited Company' }, confidence: { gstin: 0.97, legalName: 0.95, registrationType: 0.95, constitution: 0.95 }, notes: '' } }] };
    });
    setExtractor(anthropicExtractor({ apiKey: 'x', model: 'claude-sonnet-5-5' }, { messages: { create } } as any));
    const admin = await login('admin@acme.test');
    await admin.patch('/api/admin/tenant', { settings: { aiExtraction: true, dataEntry: 'automatic' } });
    try {
      const id = (await admin.post('/api/staff/vendors', { name: 'Buyer Filled Pvt Ltd', vendorType: 'DOMESTIC', contactFirstName: 'B', contactLastName: 'F', contactEmail: 'bf@auto.test', contactMobile: '9811100099', notify: false })).body.vendor.id;
      const page = (await admin.get(`/api/staff/vendors/${id}`)).body;
      expect(page.dataEntry).toBe('automatic');
      expect(page.docRequirements.find((d: any) => d.type === 'GST_CERT')).toMatchObject({ isRequired: false, appliesIf: { values: ['Yes'] } });
      const up = async (t: string) => (await admin.agent.post(`/api/staff/vendors/${id}/assist/documents`).set('X-Requested-With', 'fetch').field('docType', t).attach('file', Buffer.from(PDF), { filename: 'd.pdf', contentType: 'application/pdf' }));
      expect((await up('GST_CERT')).status).toBe(201);
      expect((await up('CANCELLED_CHEQUE')).status).toBe(201);
      const after = (await admin.get(`/api/staff/vendors/${id}`)).body;
      const p = (await db.query.vendors.findFirst({ where: eq(schema.vendors.id, id) }))!.profile as any;
      expect(p.tax).toMatchObject({ hasGst: 'Yes', gstin, gstClassification: 'Regular' });
      expect(p.basic.region).toBe('Karnataka');
      expect(p.bank.accountNumber ?? '').toBe(''); // bank details wait for confirmation…
      const cheque = after.extractions.find((e: any) => e.suggestions.some((s: any) => s.fieldId === 'bank.accountNumber'));
      expect(cheque.suggestions.find((s: any) => s.fieldId === 'bank.accountNumber').value).not.toBe('50100077788899'); // masked for staff
      // …which the buyer gives with Use.
      const r = await admin.post(`/api/staff/vendors/${id}/assist/extractions/${cheque.id}/apply`, { fieldIds: ['bank.accountNumber', 'bank.ifsc'] });
      expect(r.status).toBe(200);
      expect(r.body.applied.sort()).toEqual(['bank.accountNumber', 'bank.ifsc']);
      expect(((await db.query.vendors.findFirst({ where: eq(schema.vendors.id, id) }))!.profile as any).bank).toMatchObject({ accountNumber: '50100077788899', ifsc: 'HDFC0000123' });
      expect((await db.select().from(schema.auditLogs).where(eq(schema.auditLogs.vendorId, id))).map((a) => a.action)).toEqual(expect.arrayContaining(['AI_VALUES_AUTOFILLED', 'AI_VALUES_APPLIED']));
    } finally {
      await admin.patch('/api/admin/tenant', { settings: { aiExtraction: false, dataEntry: 'assisted' } });
    }
  });
});
