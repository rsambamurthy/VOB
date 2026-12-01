/**
 * Readiness notices: the supplier tells the buyer (and the buyer's forwarder) the goods are ready to collect — ready date,
 * pickup place and contact, packages, weight and volume, lines and quantities. Number RN-YYYY-0001. The event
 * readiness_notice.submitted / .cancelled goes to subscribed webhooks (a forwarder link subscribes by default), and the
 * buyer's freight enquiry form starts from the latest one.
 */
import { and, desc, eq } from 'drizzle-orm';
import { z } from 'zod';
import { ReadinessNoticeData } from '@integrata/api-kit';
import { db, schema } from '../../lib/db.js';
import { HttpError } from '../../lib/http.js';
import { audit } from '../../lib/audit.js';
import { env } from '../../lib/env.js';
import { logger } from '../../lib/logger.js';
import { nextYearlyNumber } from '../../lib/numbering.js';
import type { PurchaseOrder, ReadinessNotice, Tenant } from '../../db/schema.js';
import { sendMail } from '../../lib/mailer.js';
import { publishEvent } from '../webhooks.js';

const { readinessNotices: R, poLines, vendors } = schema;
const dateStr = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use a date like 2027-01-05');
const text = (max: number) => z.string().trim().max(max);

export const readinessInput = z.object({
  readyDate: dateStr,
  pickup: z.object({ name: text(200).min(1, 'Where should the goods be collected?'), city: text(100).optional().nullable(), country: text(60).optional().nullable() }),
  contact: z.object({ name: text(120).min(1, 'Who should the forwarder contact?'), email: z.string().trim().email().max(200).optional().nullable().or(z.literal('')), phone: text(40).optional().nullable() }),
  packages: z.coerce.number().int().min(1).max(100000).optional().nullable(),
  packageType: text(40).optional().nullable(),
  grossWeightKg: z.coerce.number().min(0).max(1e7).optional().nullable(),
  volumeCbm: z.coerce.number().min(0).max(1e6).optional().nullable(),
  dangerousGoods: z.boolean().default(false),
  notes: text(2000).optional().nullable(),
  lines: z.array(z.object({ lineId: z.string(), quantity: z.coerce.number().min(0).max(1e13) })).max(2000).default([]),
});
export type ReadinessInput = z.infer<typeof readinessInput>;

const num = (v: string | null) => (v === null ? null : Number(v));

/** The shared contract's data (also what buyers see). */
export async function readinessData(r: ReadinessNotice, po: PurchaseOrder) {
  const v = po.vendorId ? await db.query.vendors.findFirst({ where: eq(vendors.id, po.vendorId), columns: { name: true } }) : null;
  return ReadinessNoticeData.parse({ readinessNotice: {
    number: r.number, status: r.status, poErpId: po.erpId, poNumber: po.poNumber, revision: po.revision,
    supplier: { code: po.supplierCode, name: v?.name ?? null }, readyDate: r.readyDate,
    pickup: r.pickup ? { name: r.pickup.name, city: r.pickup.city ?? null, country: r.pickup.country ?? null } : null,
    contact: r.contact ? { name: r.contact.name, email: r.contact.email || null, phone: r.contact.phone || null } : null,
    packages: r.packages, packageType: r.packageType, grossWeightKg: num(r.grossWeightKg), volumeCbm: num(r.volumeCbm), dangerousGoods: r.dangerousGoods,
    notes: r.notes, lines: r.lines.map((l) => ({ lineNo: l.lineNo, quantity: l.quantity, uom: l.uom })),
  } });
}

export async function readinessFor(poId: string) {
  return db.select().from(R).where(eq(R.poId, poId)).orderBy(desc(R.createdAt));
}

/** The supplier says the goods are ready. Lines left out (or quantity 0) are not part of it. */
export async function submitReadiness(t: Tenant, po: PurchaseOrder, raw: unknown, by: { name: string; email?: string | null }, ip?: string) {
  if (po.status !== 'OPEN') throw new HttpError(409, 'This purchase order is closed or cancelled');
  const input = readinessInput.parse(raw);
  const all = await db.select().from(poLines).where(eq(poLines.poId, po.id));
  const chosen = input.lines.length ? input.lines.filter((l) => l.quantity > 0) : all.filter((l) => l.lineType === 'GOODS' && l.status === 'OPEN').map((l) => ({ lineId: l.id, quantity: Number(l.quantity) }));
  if (!chosen.length) throw new HttpError(400, 'Enter a quantity for at least one line');
  const lines = chosen.map((c) => {
    const l = all.find((x) => x.id === c.lineId);
    if (!l) throw new HttpError(400, 'A line is not on this order');
    return { lineId: l.id, lineNo: l.lineNo, quantity: c.quantity, uom: l.uom };
  });
  const open = await db.query.readinessNotices.findFirst({ where: and(eq(R.poId, po.id), eq(R.status, 'SUBMITTED')) });
  const row = await db.transaction(async (tx) => {
    if (open) await tx.update(R).set({ status: 'CANCELLED', cancelledAt: new Date() }).where(eq(R.id, open.id)); // a new notice replaces the open one
    const number = await nextYearlyNumber(tx, { table: R, tenantCol: R.tenantId, numberCol: R.number }, t.id, 'RN');
    const [r] = await tx.insert(R).values({
      tenantId: t.id, number, poId: po.id, vendorId: po.vendorId!, readyDate: input.readyDate,
      pickup: { name: input.pickup.name, city: input.pickup.city || null, country: input.pickup.country || null },
      contact: { name: input.contact.name, email: input.contact.email || null, phone: input.contact.phone || null },
      packages: input.packages ?? null, packageType: input.packageType || null, grossWeightKg: input.grossWeightKg == null ? null : String(input.grossWeightKg),
      volumeCbm: input.volumeCbm == null ? null : String(input.volumeCbm), dangerousGoods: input.dangerousGoods, notes: input.notes || null, lines, createdByName: by.name,
    }).returning();
    return r;
  });
  await audit({ tenantId: t.id, vendorId: po.vendorId, actor: by.email ?? by.name, action: 'PO_READY', detail: { po: po.poNumber, notice: row.number, readyDate: row.readyDate }, ip });
  await publishEvent(t.id, 'readiness_notice.submitted', await readinessData(row, po));
  if (po.buyerEmail) {
    await sendMail({ tenantId: t.id, to: po.buyerEmail, subject: `Goods ready: ${po.poNumber} (${row.number})`,
      body: `Hello ${po.buyerName ?? ''},\n\n${by.name} says the goods on purchase order ${po.poNumber} are ready on ${row.readyDate}, to collect from ${row.pickup?.name}${row.pickup?.city ? `, ${row.pickup.city}` : ''}.${row.packages ? `\n${row.packages} ${row.packageType ?? 'packages'}` : ''}${row.grossWeightKg ? `, ${Number(row.grossWeightKg)} kg` : ''}${row.volumeCbm ? `, ${Number(row.volumeCbm)} cbm` : ''}.\n\nYou can ask your forwarder for freight rates from the order.`,
      link: `${env.appBaseUrl}/staff/orders/${po.id}` }).catch((err) => logger.warn({ err }, 'readiness email failed'));
  }
  return row;
}

/** The supplier withdraws its open notice (e.g. the date slipped and a new one follows). */
export async function cancelReadiness(t: Tenant, po: PurchaseOrder, id: string, by: { name: string; email?: string | null }, ip?: string) {
  const [row] = await db.update(R).set({ status: 'CANCELLED', cancelledAt: new Date() }).where(and(eq(R.tenantId, t.id), eq(R.poId, po.id), eq(R.id, id), eq(R.status, 'SUBMITTED'))).returning();
  if (!row) throw new HttpError(404, 'No open readiness notice with that id');
  await audit({ tenantId: t.id, vendorId: po.vendorId, actor: by.email ?? by.name, action: 'PO_READY_CANCELLED', detail: { po: po.poNumber, notice: row.number }, ip });
  await publishEvent(t.id, 'readiness_notice.cancelled', await readinessData(row, po));
  return row;
}
