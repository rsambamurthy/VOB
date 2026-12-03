import { expect, test } from '@playwright/test';
import http from 'node:http';
import crypto from 'node:crypto';
import { call, staffLogin } from './helpers';

/**
 * Freight with a forwarder on Quayly, through the screens: an admin connects the forwarder; the supplier says the goods
 * are ready; the buyer asks for freight rates from the order; the forwarder's quotation comes back (signed) and the buyer
 * accepts an option. A stand-in Quayly records what VendorGate sends.
 */
test('freight: connect a forwarder, readiness notice, enquiry, quotation back, accept', async ({ browser }) => {
  const seen: { event: string; body: any }[] = [];
  const srv = http.createServer((req, res) => { let b = ''; req.on('data', (c) => (b += c)); req.on('end', () => { seen.push({ event: String(req.headers['x-integrata-event']), body: JSON.parse(b || '{}') }); res.end('{"received":true}'); }); });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
  const quaylyUrl = `http://127.0.0.1:${(srv.address() as { port: number }).port}/api/v1/inbound/vendorgate/e2e_quayly_token_0001`;
  try {
    const admin = await staffLogin(browser, 'admin@acme.test');

    // An admin connects the forwarder and gets the address and secret for its replies
    await admin.goto('/staff/admin/integrations');
    const card = admin.locator('#forwarders');
    await card.getByRole('button', { name: 'Connect a forwarder' }).click();
    await admin.fill('#fw-name', 'Harbour Freight');
    await admin.fill('#fw-url', quaylyUrl);
    await admin.fill('#fw-secret', 'whsec_from_harbour_freight_quayly_01');
    await admin.locator('.modal').getByRole('button', { name: 'Connect' }).click();
    await expect(card.locator('.alert-success')).toContainText('Give these to Harbour Freight');
    const address = (await card.locator('.alert-success .key-row .icode').nth(0).textContent())!.trim();
    const secret = (await card.locator('.alert-success .key-row .icode').nth(1).textContent())!.trim();
    expect(address).toMatch(/\/api\/v1\/inbound\/quayly\//);

    // A FOB order to an approved supplier with portal access
    const { vendors } = await call(admin, 'GET', '/api/staff/vendors?status=APPROVED');
    const precision = vendors.find((v: { name: string }) => /precision/i.test(v.name));
    await call(admin, 'POST', `/api/purchasing/vendors/${precision.id}/codes`, { code: 'E2E-FRT' }).catch(() => {});
    const { key } = await call(admin, 'POST', '/api/purchasing/api-keys', { name: 'E2E freight' });
    const po = await admin.request.post('/api/v1/purchase-orders', { headers: { Authorization: `Bearer ${key}` }, data: {
      erpId: 'E2E-FRT-1', poNumber: 'PO-E2E-FRT', supplierCode: 'E2E-FRT', currency: 'USD', poDate: '2026-12-01', incoterms: 'FOB Ningbo', buyer: { name: 'Anita Rao', email: 'admin@acme.test' },
      lines: [{ erpId: 'E2E-FRT-1-1', lineNo: 1, itemCode: 'PMP-9', description: 'Centrifugal pump', uom: 'EA', quantity: 12, unitPrice: 2000, needByDate: '2027-02-10' }] } });
    expect(po.ok()).toBeTruthy();
    const { rows } = await call(admin, 'GET', '/api/orders?q=PO-E2E-FRT');
    const poId = rows[0].id;

    // The supplier accepts and says the goods are ready
    const sup = await (await browser.newContext()).newPage();
    await sup.goto('/s/acme');
    await sup.getByLabel('Work email').fill('accounts@precision.in');
    await sup.getByRole('button', { name: 'Send code' }).click();
    await sup.locator('#s-otp').fill((await sup.locator('.alert-info strong.mono').textContent())!.trim());
    await sup.getByRole('button', { name: 'Sign in' }).click();
    await sup.waitForURL('**/vendor');
    const consent = sup.getByRole('dialog', { name: 'Privacy notice' });
    if (await consent.waitFor({ timeout: 3000 }).then(() => true, () => false)) { await consent.getByRole('checkbox').check(); await consent.getByRole('button', { name: 'Accept and continue' }).click(); }
    await sup.request.post(`/api/vendor/orders/${poId}/accept`, { headers: { 'X-Requested-With': 'fetch' }, data: {} });
    await sup.goto(`/vendor/orders/${poId}`);
    await sup.getByRole('button', { name: 'Goods ready' }).click();
    const m = sup.locator('.modal');
    await m.locator('#rd-place').fill('Harbourline factory');
    await m.locator('#rd-city').fill('Ningbo');
    await m.locator('#rd-contact').fill('Li Wei');
    await m.locator('#rd-pkg').fill('12');
    await m.locator('#rd-kg').fill('4800');
    await m.locator('#rd-cbm').fill('22.5');
    await m.getByRole('button', { name: 'Goods ready' }).click();
    await expect(sup.locator('.alert-success')).toContainText(/Readiness notice RN-\d{4}-\d{4} sent/);
    await expect.poll(() => seen.some((s) => s.event === 'readiness_notice.submitted')).toBe(true);

    // The buyer sees it on the order and asks for freight rates
    await admin.goto(`/staff/orders/${poId}`);
    const freight = admin.locator('.card', { hasText: 'Ask for freight rates' });
    await expect(freight).toContainText('Goods ready');
    await freight.getByRole('button', { name: 'Ask for freight rates' }).click();
    await expect(admin.getByRole('heading', { name: 'Ask for freight rates' })).toBeVisible();
    await expect(admin.locator('#fe-o-name')).toHaveValue('Harbourline factory');
    await expect(admin.locator('#fe-kg')).toHaveValue('4800');
    await admin.selectOption('#fe-fwd', { label: 'Harbour Freight' });
    await admin.selectOption('#fe-mode', 'FCL');
    await admin.fill('#fe-d-name', 'Chennai plant');
    await admin.getByRole('button', { name: 'Send to the forwarder' }).click();
    await expect(admin.locator('.alert-info')).toContainText('Waiting for Harbour Freight’s quotation');
    await expect.poll(() => seen.some((s) => s.event === 'freight_enquiry.requested')).toBe(true);
    const enquiryId = seen.find((s) => s.event === 'freight_enquiry.requested')!.body.data.freightEnquiry.id;

    // The forwarder's quotation comes back, signed with the secret it was given
    const money = (amount: string) => ({ amount, currency: 'USD' });
    const data = { freightQuotation: { enquiryId, number: 'QT-E2E-1', currency: 'USD', validUntil: '2099-12-31', terms: 'Subject to space', document: null,
      options: [{ index: 0, label: 'Option A', mode: 'FCL', transitDays: 18, tax: null, total: money('1320.00'), sections: [{ name: 'Main freight', subtotal: money('1320.00'), charges: [{ description: 'Ocean freight 20GP', basis: null, quantity: 1, rate: money('1320.00'), amount: money('1320.00') }] }] },
        { index: 1, label: 'Option B', mode: 'FCL', transitDays: 24, tax: null, total: money('1180.00'), sections: [{ name: 'Main freight', subtotal: money('1180.00'), charges: [{ description: 'Ocean freight 20GP via Colombo', basis: null, quantity: 1, rate: money('1180.00'), amount: money('1180.00') }] }] }] } };
    const env = { id: 'evt_e2e_1', event: 'freight_quotation.sent', product: 'quayly', tenant: 'harbour-freight', occurredAt: new Date().toISOString(), data };
    const body = JSON.stringify(env);
    const ts = String(Math.floor(Date.now() / 1000));
    const sig = `sha256=${crypto.createHmac('sha256', secret).update(`${ts}.${body}`).digest('hex')}`; // as @integrata/api-kit signs
    const r = await admin.request.post(new URL(address).pathname, { headers: { 'Content-Type': 'application/json', 'X-Integrata-Event': env.event, 'X-Integrata-Delivery': 'qyd_e2e_1', 'X-Integrata-Timestamp': ts, 'X-Integrata-Signature': sig }, data: body });
    expect(await r.json()).toMatchObject({ received: true, result: 'quotation received' });

    // The buyer compares and accepts option B
    await admin.reload();
    await expect(admin.locator('h1')).toContainText('Quotation received');
    await admin.getByRole('button', { name: 'Accept Option B' }).click();
    await admin.locator('.modal').getByRole('button', { name: 'Accept' }).click();
    await expect(admin.locator('h1')).toContainText('Accepted');
    await expect.poll(() => seen.find((s) => s.event === 'freight_quotation.accepted')?.body.data.freightQuotation.option).toBe(1);
    await admin.getByRole('link', { name: 'Freight', exact: true }).click();
    await expect(admin.locator('tbody tr', { hasText: 'PO-E2E-FRT' })).toContainText('Accepted');
  } finally { srv.close(); }
});
