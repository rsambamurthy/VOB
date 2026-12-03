/**
 * "Sign in with Integrata": staff sign in with their Integrata account (the account service, Integrata Standard step 5).
 * The workspace is linked to an Integrata company (tenants.integrata_org_id) by an administrator; each person is linked to
 * their account (users.integrata_sub) the first time they sign in, by their confirmed email address. People are still
 * added to the workspace here (invitations, roles); Integrata only says who they are and for which company.
 * The OpenID Connect work is the server kit's integrataSignIn() — never re-written here.
 */
import { and, eq } from 'drizzle-orm';
import { companyToLink, integrataSignIn, matchIntegrataUser, type IntegrataIdentity, type IntegrataSignIn } from '@integrata/server-kit';
import { db, schema } from '../lib/db.js';
import { env } from '../lib/env.js';
import { HttpError } from '../lib/http.js';
import { audit } from '../lib/audit.js';
import type { Tenant } from '../db/schema.js';
import type { PasswordLogin } from './sso.js';

export interface IntegrataSettings {
  /** With Integrata sign-in on, passwords may be kept for everyone, only for administrators (break-glass), or switched off. */
  passwordLogin: PasswordLogin;
  orgName?: string;
  linkedAt?: string;
  linkedBy?: string;
}

/** Configured for this installation (never on-prem: no outbound call may be required there). */
export const integrataOn = () => !env.onPrem && !!env.int.INTEGRATA_ISSUER && !!env.int.INTEGRATA_CLIENT_ID && !!env.int.INTEGRATA_CLIENT_SECRET;

let client: IntegrataSignIn | undefined;
export function integrata() {
  if (!integrataOn()) throw new HttpError(404, 'Sign in with Integrata is not set up here.', undefined, 'NO_INTEGRATA');
  return (client ??= integrataSignIn({
    issuer: env.int.INTEGRATA_ISSUER!, clientId: env.int.INTEGRATA_CLIENT_ID!, clientSecret: env.int.INTEGRATA_CLIENT_SECRET!,
    redirectUri: `${env.appBaseUrl}/api/auth/integrata/callback`, postLogoutRedirectUri: `${env.appBaseUrl}/login`,
    allowInsecure: !env.isProd,
  }));
}
/** Tests use a stand-in for the account service (the kit's OpenID Connect side is tested in the platform repo). */
export const useIntegrataClient = (c?: IntegrataSignIn) => { client = c; };

/** The workspace's Integrata settings, when it is linked. */
export const integrataOf = (t: Tenant): IntegrataSettings | undefined => (t.integrataOrgId ? { passwordLogin: 'everyone', ...t.settings.integrata } : undefined);

/** Links the workspace to the company the administrator just signed in with. */
export async function linkWorkspace(tenant: Tenant, adminEmail: string, adminUserId: string, who: IntegrataIdentity, ip?: string) {
  const org = companyToLink(who);
  const other = await db.query.tenants.findFirst({ where: eq(schema.tenants.integrataOrgId, org.id) });
  if (other && other.id !== tenant.id) throw new HttpError(409, `${org.name} is already linked to another VendorGate workspace.`, undefined, 'ALREADY_LINKED');
  const settings: IntegrataSettings = { passwordLogin: tenant.settings.integrata?.passwordLogin ?? 'everyone', orgName: org.name, linkedAt: new Date().toISOString(), linkedBy: adminEmail };
  await db.update(schema.tenants).set({ integrataOrgId: org.id, settings: { ...tenant.settings, integrata: settings } }).where(eq(schema.tenants.id, tenant.id));
  // The administrator proved both identities: link their own account too.
  await db.update(schema.users).set({ integrataSub: null }).where(and(eq(schema.users.tenantId, tenant.id), eq(schema.users.integrataSub, who.sub)));
  await db.update(schema.users).set({ integrataSub: who.sub }).where(eq(schema.users.id, adminUserId));
  await audit({ tenantId: tenant.id, actor: adminEmail, action: 'INTEGRATA_LINKED', detail: { company: org.name }, ip });
}

export async function unlinkWorkspace(tenant: Tenant, actor: string, ip?: string) {
  const { integrata: _old, ...rest } = tenant.settings;
  await db.update(schema.tenants).set({ integrataOrgId: null, settings: rest }).where(eq(schema.tenants.id, tenant.id));
  await db.update(schema.users).set({ integrataSub: null }).where(eq(schema.users.tenantId, tenant.id));
  await audit({ tenantId: tenant.id, actor, action: 'INTEGRATA_UNLINKED', detail: { company: tenant.settings.integrata?.orgName }, ip });
}

/** The workspace and user for someone who signed in with Integrata (the kit's rules, shared by every product). */
export async function staffFor(who: IntegrataIdentity) {
  const { workspace: tenant, user } = await matchIntegrataUser(who, {
    product: 'VendorGate',
    workspaceFor: (orgId) => db.query.tenants.findFirst({ where: eq(schema.tenants.integrataOrgId, orgId) }),
    userBySub: (t, sub) => db.query.users.findFirst({ where: and(eq(schema.users.tenantId, t.id), eq(schema.users.integrataSub, sub)) }),
    userByEmail: (t, email) => db.query.users.findFirst({ where: and(eq(schema.users.tenantId, t.id), eq(schema.users.email, email)) }),
    subOf: (u) => u.integrataSub,
    link: async (_t, u, sub) => { await db.update(schema.users).set({ integrataSub: sub }).where(eq(schema.users.id, u.id)); },
    disabled: (u) => u.status === 'DISABLED',
    requiresTwoStep: (t) => !!t.settings.requireMfa,
    refused: (t, reason) => audit({ tenantId: t.id, actor: who.email, action: 'LOGIN_INTEGRATA_REFUSED', detail: { reason } }),
  });
  if (tenant.status !== 'ACTIVE') throw new HttpError(403, 'This workspace is suspended. Contact support.');
  if (user.status === 'INVITED') await db.update(schema.users).set({ status: 'ACTIVE', ...(who.name ? { name: who.name } : {}) }).where(eq(schema.users.id, user.id));
  return { tenant, user };
}
