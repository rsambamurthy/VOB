/** The API kit's Idempotency-Key store for /api/v1, in the api_idempotency table (24 hours; old rows dropped by webhooks.sweep). */
import { and, eq, lt } from 'drizzle-orm';
import type { IdempotencyStore } from '@integrata/api-kit';
import { db, schema } from '../lib/db.js';

const { apiIdempotency } = schema;
const where = (tenantId: string, key: string) => and(eq(apiIdempotency.tenantId, tenantId), eq(apiIdempotency.key, key));

export const idempotencyStore: IdempotencyStore = {
  async get(tenantId, key) {
    const r = await db.query.apiIdempotency.findFirst({ where: where(tenantId, key) });
    return r ? { requestHash: r.requestHash, status: r.status, body: r.body, createdAt: r.createdAt } : null;
  },
  async begin(tenantId, key, requestHash) {
    const r = await db.insert(apiIdempotency).values({ tenantId, key, requestHash }).onConflictDoNothing().returning();
    return r.length > 0;
  },
  async finish(tenantId, key, status, body) { await db.update(apiIdempotency).set({ status, body: body as object }).where(where(tenantId, key)); },
  async release(tenantId, key) { await db.delete(apiIdempotency).where(where(tenantId, key)); },
};

export const dropOldIdempotencyKeys = () => db.delete(apiIdempotency).where(lt(apiIdempotency.createdAt, new Date(Date.now() - 25 * 3600_000)));
