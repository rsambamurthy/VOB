/** "Sign in with Integrata" (services/integrata.ts): start, the account service's reply, and linking the workspace. */
import { Router } from 'express';
import { integrataRoutes } from '@integrata/server-kit';
import { and, count, eq, isNotNull } from 'drizzle-orm';
import { z } from 'zod';
import { db, schema } from '../lib/db.js';
import { env } from '../lib/env.js';
import { ah, HttpError } from '../lib/http.js';
import { audit } from '../lib/audit.js';
import { logger } from '../lib/logger.js';
import { createSession, requireStaff, staffCtx } from '../auth/session.js';
import { loginLimiter } from '../lib/rateLimits.js';
import { integrata, integrataOf, integrataOn, linkWorkspace, staffFor, unlinkWorkspace } from '../services/integrata.js';

/** The kit's routes (/info, /start, /link, /callback) with VendorGate's sessions and rules. */
export const integrataAuthRouter = integrataRoutes({
  client: () => (integrataOn() ? integrata() : undefined),
  appBaseUrl: env.appBaseUrl, secureCookies: env.isProd, loginPath: '/login', adminPath: '/staff/admin/sign-in', defaultNext: '/staff',
  // Only pages inside the staff app are allowed as the place to land after sign-in.
  safeNext: (n) => (typeof n === 'string' && /^\/staff(\/[\w\-/?=&.%]*)?$/.test(n) ? n : undefined),
  limiter: loginLimiter,
  linkRequester: (req) => {
    const s = req.staff;
    if (!s || s.mfaPending) throw new HttpError(401, 'Please sign in');
    if (!s.permissions.has('tenant.settings')) throw new HttpError(403, 'You don’t have permission to do this.');
    return `${s.tenant.id}:${s.user.id}`;
  },
  link: async (req, requester, who) => {
    // The same administrator must still be signed in here.
    const [tenantId, userId] = requester.split(':');
    const s = req.staff;
    if (!s || s.mfaPending || s.tenant.id !== tenantId || s.user.id !== userId || !s.permissions.has('tenant.settings')) throw new HttpError(403, 'Sign in to VendorGate as the administrator who started the link, then try again.');
    await linkWorkspace(s.tenant, s.user.email, s.user.id, who, req.ip);
  },
  signIn: async (req, res, who) => {
    const { tenant, user } = await staffFor(who);
    await createSession(req, res, { kind: 'STAFF', tenant, userId: user.id, sso: true });
    await db.update(schema.users).set({ lastLoginAt: new Date(), failedLogins: 0, lockedUntil: null }).where(eq(schema.users.id, user.id));
    await audit({ tenantId: tenant.id, actor: user.email, action: 'LOGIN_INTEGRATA', detail: { amr: who.amr }, ip: req.ip });
  },
  logger,
});

/* ---------- Administration → Sign-in → Integrata ---------- */

export const integrataAdminRouter = Router();

async function adminView(tenantId: string) {
  const tenant = (await db.query.tenants.findFirst({ where: eq(schema.tenants.id, tenantId) }))!;
  const i = integrataOf(tenant);
  const [{ n }] = await db.select({ n: count() }).from(schema.users).where(and(eq(schema.users.tenantId, tenantId), isNotNull(schema.users.integrataSub)));
  return {
    available: integrataOn(),
    linked: !!i, company: i?.orgName ?? null, linkedAt: i?.linkedAt ?? null, linkedBy: i?.linkedBy ?? null,
    passwordLogin: i?.passwordLogin ?? 'everyone', linkedPeople: n,
    issuer: integrataOn() ? env.int.INTEGRATA_ISSUER : null,
  };
}

integrataAdminRouter.get('/', requireStaff('tenant.settings'), ah(async (req, res) => { res.json(await adminView(staffCtx(req).tenant.id)); }));

integrataAdminRouter.put('/', requireStaff('tenant.settings'), ah(async (req, res) => {
  const s = staffCtx(req);
  const { passwordLogin } = z.object({ passwordLogin: z.enum(['everyone', 'admins', 'off']) }).parse(req.body);
  const i = integrataOf(s.tenant);
  if (!i) throw new HttpError(400, 'Link the workspace to your Integrata company first.');
  // Don't lock everyone out: the person switching passwords off must be able to sign in with Integrata themselves.
  if (passwordLogin !== 'everyone') {
    const me = await db.query.users.findFirst({ where: eq(schema.users.id, s.user.id) });
    if (!me?.integrataSub) throw new HttpError(400, 'Sign in once with “Sign in with Integrata” yourself before limiting password sign-in.', undefined, 'NOT_LINKED_SELF');
  }
  await db.update(schema.tenants).set({ settings: { ...s.tenant.settings, integrata: { ...i, passwordLogin } } }).where(eq(schema.tenants.id, s.tenant.id));
  await audit({ tenantId: s.tenant.id, actor: s.user.email, action: 'INTEGRATA_SETTINGS_CHANGED', detail: { passwordLogin }, ip: req.ip });
  res.json(await adminView(s.tenant.id));
}));

integrataAdminRouter.delete('/', requireStaff('tenant.settings'), ah(async (req, res) => {
  const s = staffCtx(req);
  if (!s.tenant.integrataOrgId) throw new HttpError(400, 'This workspace is not linked to Integrata.');
  await unlinkWorkspace(s.tenant, s.user.email, req.ip);
  res.json(await adminView(s.tenant.id));
}));
