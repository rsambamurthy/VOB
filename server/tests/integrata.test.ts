/**
 * "Sign in with Integrata": linking the workspace to an Integrata company, signing staff in by their Integrata account,
 * and limiting password sign-in. The account service is a stand-in here; the OpenID Connect side (the server kit's
 * integrataSignIn) is tested end to end against the real account service in integrata-platform/apps/account.
 */
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { and, eq, ne } from 'drizzle-orm';
import type { IntegrataIdentity, IntegrataSignIn } from '@integrata/server-kit';
import { IntegrataSignInError } from '@integrata/server-kit';
import { DEMO_PASSWORD, client, globexAdmin, login } from './helpers.js';
import { db, schema } from '../src/lib/db.js';
import { env } from '../src/lib/env.js';
import { useIntegrataClient } from '../src/services/integrata.js';

const ORG = 'b9f8d0c2-0000-4000-8000-000000000001';
const people = new Map<string, Omit<IntegrataIdentity, 'idToken'> & { next?: string }>();
let n = 0;

/** Stand-in account service: start() remembers `next`; the test decides who comes back with each code. */
const fake: IntegrataSignIn = {
  async start(o = {}) { n += 1; return { url: `https://account.test/oidc/auth?n=${n}${o.switchCompany ? '&prompt=consent' : ''}`, pending: `p${n}|${o.next ?? ''}` }; },
  async finish(url, pending) {
    if (!pending) throw new IntegrataSignInError('Your sign-in took too long', 'SIGN_IN_EXPIRED');
    const who = people.get(url.searchParams.get('code') ?? '');
    if (!who) throw new IntegrataSignInError('Integrata could not confirm who you are');
    return { ...who, idToken: 'id-token', next: pending.split('|')[1] || undefined };
  },
  async logoutUrl() { return 'https://account.test/oidc/session/end'; },
};

const person = (code: string, p: Partial<Omit<IntegrataIdentity, 'idToken'>> & { email: string }) =>
  people.set(code, { sub: `sub-${p.email}`, emailVerified: true, name: p.email.split('@')[0], org: { id: ORG, name: 'Globex Group', role: 'MEMBER' }, amr: ['pwd'], ...p });

/** Goes through /start (keeps the pending cookie) and comes back with `code`. */
async function signIn(c: ReturnType<typeof client>, code: string, path = '/api/auth/integrata/start?next=/staff/vendors') {
  const start = await c.agent.get(path).redirects(0);
  expect(start.status).toBe(303);
  expect(start.headers.location).toMatch(/^https:\/\/account\.test\//);
  return c.agent.get(`/api/auth/integrata/callback?code=${code}&state=s`).redirects(0);
}
const errorOf = (location: string) => new URL(location, 'http://x').searchParams.get('integrataError');

beforeAll(() => {
  Object.assign(env.int, { INTEGRATA_ISSUER: 'https://account.test', INTEGRATA_CLIENT_ID: 'vendorgate', INTEGRATA_CLIENT_SECRET: 'secret-0123456789abcdef' });
  useIntegrataClient(fake);
});

afterAll(async () => {
  const t = await db.query.tenants.findFirst({ where: eq(schema.tenants.slug, 'globex') });
  const { integrata: _i, ...settings } = t!.settings;
  await db.update(schema.tenants).set({ integrataOrgId: null, settings }).where(eq(schema.tenants.id, t!.id));
  await db.update(schema.users).set({ integrataSub: null }).where(eq(schema.users.tenantId, t!.id));
  // Other files count globex's users: remove the one added here.
  const neha = await db.query.users.findFirst({ where: eq(schema.users.email, 'neha@globex.test') });
  if (neha) { await db.delete(schema.sessions).where(eq(schema.sessions.userId, neha.id)); await db.delete(schema.userRoles).where(eq(schema.userRoles.userId, neha.id)); await db.delete(schema.users).where(eq(schema.users.id, neha.id)).catch(async () => { await db.update(schema.users).set({ status: 'DISABLED', email: `removed-${neha.id}@globex.test` }).where(eq(schema.users.id, neha.id)); }); }
  Object.assign(env.int, { INTEGRATA_ISSUER: undefined, INTEGRATA_CLIENT_ID: undefined, INTEGRATA_CLIENT_SECRET: undefined });
  useIntegrataClient(undefined);
});

describe('Sign in with Integrata', () => {
  test('the login page shows the button only when the installation is set up', async () => {
    expect((await client().get('/api/auth/integrata/info')).body).toEqual({ enabled: true });
  });

  test('an unlinked company is refused with a plain message', async () => {
    person('c1', { email: 'admin@globex.test' });
    const r = await signIn(client(), 'c1');
    expect(r.headers.location).toMatch(/\/login\?/);
    expect(errorOf(r.headers.location)).toMatch(/Globex Group isn’t linked to a VendorGate workspace yet/);
  });

  test('an administrator links the workspace; members of the company can then sign in', async () => {
    const admin = await globexAdmin();
    expect((await admin.get('/api/admin/integrata')).body).toMatchObject({ available: true, linked: false });
    // A member of the Integrata company can't link it.
    person('m1', { email: 'admin@globex.test' });
    let r = await signIn(admin, 'm1', '/api/auth/integrata/link');
    expect(r.headers.location).toMatch(/\/staff\/admin\/sign-in\?integrataError=/);
    expect(errorOf(r.headers.location)).toMatch(/Only an owner or administrator/);

    person('a1', { email: 'admin@globex.test', org: { id: ORG, name: 'Globex Group', role: 'OWNER' } });
    r = await signIn(admin, 'a1', '/api/auth/integrata/link');
    expect(r.headers.location).toMatch(/\/staff\/admin\/sign-in\?integrata=linked$/);
    const view = (await admin.get('/api/admin/integrata')).body;
    expect(view).toMatchObject({ linked: true, company: 'Globex Group', linkedBy: 'admin@globex.test', passwordLogin: 'everyone', linkedPeople: 1 });

    // Signing in: matched by account, lands on the page asked for, no password.
    const c = client();
    r = await signIn(c, 'a1');
    expect(r.headers.location).toMatch(/\/staff\/vendors$/);
    const me = (await c.get('/api/auth/me')).body;
    expect(me.user.email).toBe('admin@globex.test');
    expect(me.tenant.slug).toBe('globex');
    const audit = await db.query.auditLogs.findFirst({ where: eq(schema.auditLogs.action, 'LOGIN_INTEGRATA') });
    expect(audit?.actor).toBe('admin@globex.test');
  });

  test('linking needs the administrator still signed in, and a company links to one workspace only', async () => {
    person('x1', { email: 'admin@globex.test', org: { id: ORG, name: 'Globex Group', role: 'OWNER' } });
    // No staff session: /link refuses before going to Integrata.
    expect((await client().agent.get('/api/auth/integrata/link').redirects(0)).status).toBe(401);
    // Someone from acme can't take over the company linked to globex.
    const acme = await login('admin@acme.test');
    person('x2', { email: 'admin@acme.test', org: { id: ORG, name: 'Globex Group', role: 'OWNER' } });
    const r = await signIn(acme, 'x2', '/api/auth/integrata/link');
    expect(errorOf(r.headers.location)).toMatch(/already linked to another VendorGate workspace/);
  });

  test('people are matched by confirmed email the first time, and never created here', async () => {
    const admin = await globexAdmin();
    const globex = await db.query.tenants.findFirst({ where: eq(schema.tenants.slug, 'globex') });
    const role = await db.query.roles.findFirst({ where: and(eq(schema.roles.tenantId, globex!.id), ne(schema.roles.key, 'ADMIN')) });
    expect((await admin.post('/api/admin/users', { name: 'Neha Iyer', email: 'neha@globex.test', roleIds: [role!.id] })).status).toBe(201);
    // Unconfirmed email: not matched.
    person('n0', { email: 'neha@globex.test', emailVerified: false });
    let r = await signIn(client(), 'n0');
    expect(errorOf(r.headers.location)).toMatch(/doesn’t have access to this workspace yet/);
    person('n1', { email: 'neha@globex.test' });
    r = await signIn(client(), 'n1');
    expect(r.headers.location).toMatch(/\/staff\/vendors$/);
    const neha = await db.query.users.findFirst({ where: eq(schema.users.email, 'neha@globex.test') });
    expect(neha).toMatchObject({ status: 'ACTIVE', integrataSub: 'sub-neha@globex.test' });
    // Someone else with that email address but another account can't take it over.
    person('n2', { email: 'neha@globex.test', sub: 'another-account' });
    r = await signIn(client(), 'n2');
    expect(errorOf(r.headers.location)).toMatch(/doesn’t have access/);
    // Strangers are not created.
    person('s1', { email: 'stranger@globex.test' });
    expect(errorOf((await signIn(client(), 's1')).headers.location)).toMatch(/Ask your administrator to add you/);
  });

  test('a workspace that requires two-step only accepts Integrata sign-ins done with two-step', async () => {
    const admin = await globexAdmin();
    const t = await db.query.tenants.findFirst({ where: eq(schema.tenants.slug, 'globex') });
    await db.update(schema.tenants).set({ settings: { ...t!.settings, requireMfa: true } }).where(eq(schema.tenants.id, t!.id));
    person('t1', { email: 'neha@globex.test', amr: ['pwd'] });
    expect(errorOf((await signIn(client(), 't1')).headers.location)).toMatch(/requires two-step sign-in/);
    person('t2', { email: 'neha@globex.test', amr: ['pwd', 'otp'] });
    const c = client();
    expect((await signIn(c, 't2')).headers.location).toMatch(/\/staff\/vendors$/);
    // No VendorGate two-step set-up is asked for on top.
    expect((await c.get('/api/auth/me')).body.mfaSetupRequired).toBe(false);
    await db.update(schema.tenants).set({ settings: { ...t!.settings, requireMfa: false } }).where(eq(schema.tenants.id, t!.id));
  });

  test('passwords can be limited to administrators, or switched off', async () => {
    const admin = await globexAdmin();
    // Neha has no admin role: with passwords for administrators only, she must use Integrata.
    await db.update(schema.users).set({ passwordHash: (await db.query.users.findFirst({ where: eq(schema.users.email, 'admin@globex.test') }))!.passwordHash })
      .where(eq(schema.users.email, 'neha@globex.test'));
    const r = await admin.put('/api/admin/integrata', { passwordLogin: 'admins' });
    expect(r.status).toBe(200);
    const refused = await client().post('/api/auth/login', { workspace: 'globex', email: 'neha@globex.test', password: DEMO_PASSWORD });
    expect(refused.status).toBe(403);
    expect(refused.body.code).toBe('USE_INTEGRATA');
    await login('admin@globex.test', 'globex'); // break-glass
    // An administrator who never signed in with Integrata can't switch passwords off.
    await db.update(schema.users).set({ integrataSub: null }).where(eq(schema.users.email, 'admin@globex.test'));
    expect((await admin.put('/api/admin/integrata', { passwordLogin: 'off' })).body.code).toBe('NOT_LINKED_SELF');
    await admin.put('/api/admin/integrata', { passwordLogin: 'everyone' });
  });

  test('unlinking forgets the company and every person’s link', async () => {
    const admin = await globexAdmin();
    const r = await admin.del('/api/admin/integrata');
    expect(r.body).toMatchObject({ linked: false, linkedPeople: 0 });
    person('u1', { email: 'neha@globex.test' });
    expect(errorOf((await signIn(client(), 'u1')).headers.location)).toMatch(/isn’t linked/);
    const actions = (await db.select({ a: schema.auditLogs.action }).from(schema.auditLogs)).map((x) => x.a);
    expect(actions).toEqual(expect.arrayContaining(['INTEGRATA_LINKED', 'INTEGRATA_UNLINKED', 'INTEGRATA_SETTINGS_CHANGED', 'LOGIN_INTEGRATA_REFUSED']));
  });

  test('off by default (and always on-prem): the routes answer 404 and the login page has no button', async () => {
    Object.assign(env.int, { INTEGRATA_ISSUER: undefined });
    expect((await client().get('/api/auth/integrata/info')).body).toEqual({ enabled: false });
    const r = await client().agent.get('/api/auth/integrata/start').redirects(0);
    expect(errorOf(r.headers.location)).toMatch(/not set up here/);
    Object.assign(env.int, { INTEGRATA_ISSUER: 'https://account.test' });
  });
});
