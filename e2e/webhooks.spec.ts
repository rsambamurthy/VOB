import { expect, test } from '@playwright/test';
import http from 'node:http';
import { staffLogin } from './helpers';

test('webhooks: an admin adds an endpoint with the receiver’s secret, sends a test and sees the delivery', async ({ browser }) => {
  const seen: string[] = [];
  const srv = http.createServer((req, res) => { seen.push(String(req.headers['x-integrata-event'])); res.end('ok'); });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
  const url = `http://127.0.0.1:${(srv.address() as { port: number }).port}/inbound`;
  try {
    const admin = await staffLogin(browser, 'admin@acme.test');
    await admin.goto('/staff/admin/integrations');
    const card = admin.locator('#webhooks');
    await card.getByRole('button', { name: 'Add endpoint' }).click();
    await admin.fill('#wh-name', 'Quayly — C&F agent');
    await admin.fill('#wh-url', url);
    await admin.locator('.modal label', { hasText: 'Shipment notice (ASN) sent' }).locator('input').check();
    await admin.fill('#wh-secret', 'whsec_from_the_receiving_system_0001');
    await admin.locator('.modal').getByRole('button', { name: 'Add endpoint' }).click();
    await expect(card.locator('tbody tr', { hasText: 'Quayly — C&F agent' })).toBeVisible();
    await card.locator('tbody tr', { hasText: 'Quayly — C&F agent' }).getByRole('button', { name: 'Send test' }).click();
    await expect(card.locator('.alert-success')).toContainText('Test event delivered');
    expect(seen).toContain('webhook.tested');
    await card.locator('tbody tr', { hasText: 'Quayly — C&F agent' }).getByRole('button', { name: 'Deliveries' }).click();
    await expect(admin.locator('.modal')).toContainText('webhook.tested');
    await admin.locator('.modal').getByRole('button', { name: /close/i }).first().click().catch(() => admin.keyboard.press('Escape'));
    // the receiver made a new secret: paste it, then the test still goes through
    await card.locator('tbody tr', { hasText: 'Quayly — C&F agent' }).getByRole('button', { name: 'New secret' }).click();
    await admin.fill('#wh-new-secret', 'whsec_new_secret_from_the_receiver_02');
    await admin.locator('.modal').getByRole('button', { name: 'Use this secret' }).click();
    await expect(card.locator('.alert-success')).toContainText('now uses the receiver’s new secret');
  } finally { srv.close(); }
});
