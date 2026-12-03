import { licenceStatus } from '../lib/licence.js';
import { sourcingSummary } from '../services/sourcing/config.js';
import { contractsSummary } from '../services/contracts/config.js';
import { invoicesSummary } from '../services/invoices/config.js';
import { Router, type Request } from 'express';
import { z } from 'zod';
import { localeFor } from '../countries/registry.js';
import { and, eq } from 'drizzle-orm';
import bcrypt from 'bcryptjs';
import { newTotp, verifyTotp as checkTotp } from '@integrata/server-kit';
import { db, schema } from '../lib/db.js';
import { ah, HttpError } from '../lib/http.js';
import { checkPassword, hashPassword, passwordProblem } from '../lib/password.js';
import { decrypt, encrypt, randomToken, sha256 } from '../lib/crypto.js';
import { audit } from '../lib/audit.js';
import { sendMail } from '../lib/mailer.js';
import { env } from '../lib/env.js';
import { effectiveLimits, trialExpired } from '../lib/plans.js';
import { createSession, destroySession, revokeUserSessions, staffCtx } from '../auth/session.js';
import { consumeToken, issueToken } from '../services/users.js';
import { loginLimiter, sensitiveLimiter } from '../lib/rateLimits.js';
import { buttonLabel, isWorkspaceAdmin, ssoOf, type PasswordLogin } from '../services/sso.js';
import { integrataOf } from '../services/integrata.js';

/**
 * With single sign-on or Integrata sign-in on, password sign-in may be limited to admins (break-glass) or switched off.
 * Returns the error to give, or undefined when the password may be used.
 */
async function passwordRefusal(tenant: typeof schema.tenants.$inferSelect, userId: string) {
  const rules: [PasswordLogin | undefined, () => HttpError][] = [
    [ssoOf(tenant)?.passwordLogin, () => new HttpError(403, `This workspace signs in with single sign-on. Use “${buttonLabel(ssoOf(tenant)!)}”.`, undefined, 'USE_SSO')],
    [integrataOf(tenant)?.passwordLogin, () => new HttpError(403, 'This workspace signs in with Integrata. Use “Sign in with Integrata”.', undefined, 'USE_INTEGRATA')],
  ];
  for (const [rule, error] of rules) {
    if (!rule || rule === 'everyone') continue;
    if (rule === 'admins' && await isWorkspaceAdmin(userId, tenant.id)) continue;
    return error();
  }
  return undefined;
}

const { users, tenants, sessions } = schema;
export const staffAuthRouter = Router();

const MAX_FAILED = 5;
const LOCK_MINUTES = 15;
// Used to keep response time constant when the user doesn't exist.
const DUMMY_HASH = bcrypt.hashSync('timing-equaliser-not-a-password', 12);

const findTenant = (slug: string) => db.query.tenants.findFirst({ where: eq(tenants.slug, slug.trim().toLowerCase()) });

const verifyTotp = (secretEnc: string | null, code: string) => !!secretEnc && checkTotp(decrypt(secretEnc), code);

function me(req: Request) {
  const s = staffCtx(req);
  return {
    user: s.user,
    tenant: { id: s.tenant.id, slug: s.tenant.slug, name: s.tenant.name, branding: s.tenant.branding, settings: s.tenant.settings, ...localeFor(s.tenant.country) },
    roles: s.roles,
    permissions: [...s.permissions],
    mfaSetupRequired: s.mfaSetupRequired,
    devMailbox: env.devShowOtp,
    plan: { key: s.tenant.plan, label: effectiveLimits(s.tenant).label, trialEndsAt: s.tenant.trialEndsAt, trialExpired: trialExpired(s.tenant), features: effectiveLimits(s.tenant).features },
    support: s.support,
    deployment: env.onPrem ? 'onprem' : 'cloud',
    sourcing: sourcingSummary(s.tenant),
    contracts: contractsSummary(s.tenant),
    invoices: invoicesSummary(s.tenant),
    version: env.version,
    // On-prem: the licence banner (everyone sees read-only; administrators also see warnings ahead of the end date).
    licence: env.onPrem ? licenceBanner(s.permissions.has('tenant.settings')) : null,
  };
}
function licenceBanner(admin: boolean) {
  const l = licenceStatus();
  return { state: l.state, readOnly: l.readOnly, message: l.readOnly || admin ? l.message : null, validUntil: l.licence?.validUntil ?? null };
}

staffAuthRouter.post('/login', loginLimiter, ah(async (req, res) => {
  const { workspace, email, password } = z.object({ workspace: z.string().min(1), email: z.string().email(), password: z.string().min(1) }).parse(req.body);
  const generic = new HttpError(401, 'Workspace, email or password is incorrect');
  const tenant = await findTenant(workspace);
  const user = tenant && await db.query.users.findFirst({ where: and(eq(users.tenantId, tenant.id), eq(users.email, email.trim().toLowerCase())) });
  const ok = await checkPassword(password, user?.passwordHash ?? DUMMY_HASH);
  if (!tenant || !user || !user.passwordHash) throw generic;
  if (tenant.status !== 'ACTIVE') throw new HttpError(403, 'This workspace is suspended. Contact support.');
  if (user.lockedUntil && user.lockedUntil > new Date()) throw new HttpError(429, `Too many failed attempts. Try again after ${LOCK_MINUTES} minutes.`);
  if (!ok) {
    const failed = user.failedLogins + 1;
    await db.update(users).set({ failedLogins: failed, lockedUntil: failed >= MAX_FAILED ? new Date(Date.now() + LOCK_MINUTES * 60_000) : null }).where(eq(users.id, user.id));
    await audit({ tenantId: tenant.id, actor: user.email, action: failed >= MAX_FAILED ? 'LOGIN_LOCKED' : 'LOGIN_FAILED', ip: req.ip });
    throw generic;
  }
  if (user.status === 'DISABLED') throw new HttpError(403, 'Your account has been disabled. Contact your administrator.');
  await db.update(users).set({ failedLogins: 0, lockedUntil: null }).where(eq(users.id, user.id));
  const refusal = await passwordRefusal(tenant, user.id);
  if (refusal) {
    await audit({ tenantId: tenant.id, actor: user.email, action: 'LOGIN_PASSWORD_REFUSED', detail: { reason: refusal.code === 'USE_SSO' ? 'sso only' : 'integrata only' }, ip: req.ip });
    throw refusal;
  }
  if (user.mfaEnabled) {
    await createSession(req, res, { kind: 'STAFF', tenant, userId: user.id, mfaPending: true });
    return res.json({ mfaRequired: true });
  }
  await createSession(req, res, { kind: 'STAFF', tenant, userId: user.id });
  await db.update(users).set({ lastLoginAt: new Date() }).where(eq(users.id, user.id));
  await audit({ tenantId: tenant.id, actor: user.email, action: 'LOGIN', ip: req.ip });
  res.json({ mfaRequired: false, mfaSetupRequired: !!tenant.settings.requireMfa && !user.mfaEnabled });
}));

/** Second step of login: TOTP code or a one-time recovery code. */
staffAuthRouter.post('/mfa/verify', loginLimiter, ah(async (req, res) => {
  const s = req.staff;
  if (!s?.mfaPending) throw new HttpError(400, 'No two-factor check is pending. Sign in again.');
  const { code } = z.object({ code: z.string().min(6).max(20) }).parse(req.body);
  const user = await db.query.users.findFirst({ where: eq(users.id, s.user.id) });
  if (!user) throw new HttpError(401, 'Please sign in');
  const clean = code.replace(/\s|-/g, '');
  let ok = /^\d{6}$/.test(clean) && verifyTotp(user.mfaSecretEnc, clean);
  let usedRecovery = false;
  if (!ok) {
    const h = sha256(clean.toUpperCase());
    if (user.mfaRecoveryHashes.includes(h)) {
      ok = usedRecovery = true;
      await db.update(users).set({ mfaRecoveryHashes: user.mfaRecoveryHashes.filter((x) => x !== h) }).where(eq(users.id, user.id));
    }
  }
  if (!ok) {
    await audit({ tenantId: s.tenant.id, actor: user.email, action: 'MFA_FAILED', ip: req.ip });
    throw new HttpError(401, 'That code is not valid');
  }
  // Rotate the session so the pre-MFA token can't be reused.
  await destroySession(res, 'STAFF', s.sessionId);
  await createSession(req, res, { kind: 'STAFF', tenant: s.tenant, userId: user.id });
  await db.update(users).set({ lastLoginAt: new Date() }).where(eq(users.id, user.id));
  await audit({ tenantId: s.tenant.id, actor: user.email, action: usedRecovery ? 'LOGIN_RECOVERY_CODE' : 'LOGIN', ip: req.ip });
  res.json({ ok: true, recoveryCodesLeft: usedRecovery ? user.mfaRecoveryHashes.length - 1 : undefined });
}));

staffAuthRouter.post('/logout', ah(async (req, res) => {
  await destroySession(res, 'STAFF', req.staff?.sessionId);
  res.json({ ok: true });
}));

staffAuthRouter.get('/me', ah(async (req, res) => {
  if (!req.staff) throw new HttpError(401, 'Please sign in');
  if (req.staff.mfaPending) return res.json({ mfaPending: true });
  res.json(me(req));
}));

/* ---------- Invites & password reset ---------- */

staffAuthRouter.get('/invite/:token', ah(async (req, res) => {
  const { user, tenant } = await consumeToken(req.params.token, 'INVITE', { markUsed: false });
  // Single sign-on only: the invitee signs in with the workspace's provider instead of setting a password.
  const refusal = await passwordRefusal(tenant, user.id);
  const sso = refusal?.code === 'USE_SSO' ? { label: buttonLabel(ssoOf(tenant)!) } : undefined;
  // Integrata only: the invitee signs in with their Integrata account (same email address).
  res.json({ name: user.name, email: user.email, workspace: tenant.slug, tenantName: tenant.name, sso, integrata: refusal?.code === 'USE_INTEGRATA' });
}));

staffAuthRouter.post('/accept-invite', sensitiveLimiter, ah(async (req, res) => {
  const { token, name, password } = z.object({ token: z.string(), name: z.string().min(2).max(100), password: z.string() }).parse(req.body);
  const { user: peek, tenant: peekTenant } = await consumeToken(token, 'INVITE', { markUsed: false });
  const problem = passwordProblem(password, { email: peek.email, name });
  if (problem) throw new HttpError(400, problem);
  const refusal = await passwordRefusal(peekTenant, peek.id);
  if (refusal) throw refusal;
  const { user, tenant } = await consumeToken(token, 'INVITE');
  await db.update(users).set({ name: name.trim(), passwordHash: await hashPassword(password), status: 'ACTIVE', passwordChangedAt: new Date(), lastLoginAt: new Date() }).where(eq(users.id, user.id));
  await audit({ tenantId: tenant.id, actor: user.email, action: 'INVITE_ACCEPTED', ip: req.ip });
  await createSession(req, res, { kind: 'STAFF', tenant, userId: user.id });
  res.json({ ok: true, mfaSetupRequired: !!tenant.settings.requireMfa });
}));

staffAuthRouter.post('/forgot-password', sensitiveLimiter, ah(async (req, res) => {
  const { workspace, email } = z.object({ workspace: z.string().min(1), email: z.string().email() }).parse(req.body);
  const tenant = await findTenant(workspace);
  const user = tenant && await db.query.users.findFirst({ where: and(eq(users.tenantId, tenant.id), eq(users.email, email.trim().toLowerCase())) });
  if (tenant && user && user.status === 'ACTIVE') {
    const token = await issueToken(tenant.id, user.id, 'PASSWORD_RESET');
    await sendMail({ tenantId: tenant.id, to: user.email, subject: 'Reset your password',
      body: `Hello ${user.name},\n\nSomeone (hopefully you) asked to reset your password for the ${tenant.name} workspace. The link below is valid for 1 hour. If this wasn't you, you can ignore this email.`,
      link: `${env.appBaseUrl}/reset-password/${token}` });
    await audit({ tenantId: tenant.id, actor: user.email, action: 'PASSWORD_RESET_REQUESTED', ip: req.ip });
  }
  // Same response either way, so the endpoint can't be used to discover accounts.
  res.json({ ok: true });
}));

staffAuthRouter.post('/reset-password', sensitiveLimiter, ah(async (req, res) => {
  const { token, password } = z.object({ token: z.string(), password: z.string() }).parse(req.body);
  const { user: peek } = await consumeToken(token, 'PASSWORD_RESET', { markUsed: false });
  const problem = passwordProblem(password, { email: peek.email });
  if (problem) throw new HttpError(400, problem);
  const { user, tenant } = await consumeToken(token, 'PASSWORD_RESET');
  await db.update(users).set({ passwordHash: await hashPassword(password), passwordChangedAt: new Date(), failedLogins: 0, lockedUntil: null }).where(eq(users.id, user.id));
  await revokeUserSessions(user.id);
  await audit({ tenantId: tenant.id, actor: user.email, action: 'PASSWORD_RESET', ip: req.ip });
  res.json({ ok: true, workspace: tenant.slug });
}));

/* ---------- Signed-in account security ---------- */

/** Allowed while MFA setup is required (so users can enrol). */
function requireFullSession(req: Request) {
  const s = staffCtx(req);
  if (s.mfaPending) throw new HttpError(401, 'Two-factor verification required');
  return s;
}

staffAuthRouter.post('/change-password', sensitiveLimiter, ah(async (req, res) => {
  const s = requireFullSession(req);
  const { currentPassword, newPassword } = z.object({ currentPassword: z.string(), newPassword: z.string() }).parse(req.body);
  const user = await db.query.users.findFirst({ where: eq(users.id, s.user.id) });
  if (!user?.passwordHash || !(await checkPassword(currentPassword, user.passwordHash))) throw new HttpError(400, 'Current password is incorrect');
  const problem = passwordProblem(newPassword, { email: user.email });
  if (problem) throw new HttpError(400, problem);
  await db.update(users).set({ passwordHash: await hashPassword(newPassword), passwordChangedAt: new Date() }).where(eq(users.id, user.id));
  await revokeUserSessions(user.id, s.sessionId);
  await audit({ tenantId: s.tenant.id, actor: user.email, action: 'PASSWORD_CHANGED', ip: req.ip });
  res.json({ ok: true });
}));

staffAuthRouter.post('/mfa/setup', ah(async (req, res) => {
  const s = requireFullSession(req);
  if (s.user.mfaEnabled) throw new HttpError(409, 'Two-factor authentication is already on');
  const t = await newTotp({ issuer: `${s.tenant.branding.productName ?? 'VendorGate'} (${s.tenant.slug})`, account: s.user.email });
  await db.update(users).set({ mfaSecretEnc: encrypt(t.secret) }).where(eq(users.id, s.user.id));
  res.json(t);
}));

staffAuthRouter.post('/mfa/enable', sensitiveLimiter, ah(async (req, res) => {
  const s = requireFullSession(req);
  const { code } = z.object({ code: z.string().regex(/^\d{6}$/, 'Enter the 6-digit code from your app') }).parse(req.body);
  const user = await db.query.users.findFirst({ where: eq(users.id, s.user.id) });
  if (!user || !verifyTotp(user.mfaSecretEnc, code)) throw new HttpError(400, 'That code didn’t match. Check the time on your phone and try again.');
  const codes = Array.from({ length: 10 }, () => randomToken(6).replace(/[-_]/g, 'X').slice(0, 8).toUpperCase());
  await db.update(users).set({ mfaEnabled: true, mfaRecoveryHashes: codes.map(sha256) }).where(eq(users.id, user.id));
  await revokeUserSessions(user.id, s.sessionId);
  await audit({ tenantId: s.tenant.id, actor: user.email, action: 'MFA_ENABLED', ip: req.ip });
  res.json({ recoveryCodes: codes });
}));

staffAuthRouter.post('/mfa/disable', sensitiveLimiter, ah(async (req, res) => {
  const s = requireFullSession(req);
  if (s.tenant.settings.requireMfa) throw new HttpError(409, 'Your workspace requires two-factor authentication');
  const { password, code } = z.object({ password: z.string(), code: z.string() }).parse(req.body);
  const user = await db.query.users.findFirst({ where: eq(users.id, s.user.id) });
  if (!user?.passwordHash || !(await checkPassword(password, user.passwordHash)) || !verifyTotp(user.mfaSecretEnc, code)) throw new HttpError(400, 'Password or code is incorrect');
  await db.update(users).set({ mfaEnabled: false, mfaSecretEnc: null, mfaRecoveryHashes: [] }).where(eq(users.id, user.id));
  await audit({ tenantId: s.tenant.id, actor: user.email, action: 'MFA_DISABLED', ip: req.ip });
  res.json({ ok: true });
}));

staffAuthRouter.get('/sessions', ah(async (req, res) => {
  const s = requireFullSession(req);
  const rows = await db.select({ id: sessions.id, createdAt: sessions.createdAt, lastSeenAt: sessions.lastSeenAt, ip: sessions.ip, userAgent: sessions.userAgent })
    .from(sessions).where(and(eq(sessions.userId, s.user.id), eq(sessions.mfaPending, false)));
  res.json(rows.map((r) => ({ ...r, current: r.id === s.sessionId })));
}));

staffAuthRouter.post('/sessions/revoke-others', ah(async (req, res) => {
  const s = requireFullSession(req);
  await revokeUserSessions(s.user.id, s.sessionId);
  res.json({ ok: true });
}));
