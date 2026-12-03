import { useEffect, useState } from 'react';
import { Link, Outlet, useLocation, useNavigate } from 'react-router-dom';
import { api } from '../lib/api';
import { NavIcon, AppFrame, type FrameEntry, type FrameGroup, type FrameLink } from '@integrata/ui';
import { useSession } from '../lib/session';
import { loc } from '../lib/format';
import { PoweredBy } from './Brand';
import { useHelp } from '../help/HelpPanel';
import { AskBox } from '../pages/Ask';

type L = FrameLink & { show: boolean };

export function StaffShell() {
  const { me, can, signOut } = useSession();
  const nav = useNavigate();
  const { openHelp } = useHelp();
  const { pathname } = useLocation();
  // Supplier applications waiting for review (from "Become a supplier" links).
  const [applications, setApplications] = useState<number>();
  const canScreen = !!me && can('vendors.create');
  useEffect(() => { if (canScreen) api<{ pending: number }>('/staff/applications/count').then((r) => setApplications(r.pending)).catch(() => {}); }, [canScreen, pathname]);
  // Contracts waiting for a decision (contract watch).
  const [watchN, setWatchN] = useState<number>();
  const canContracts = !!me?.contracts?.on && can('contracts.view');
  useEffect(() => { if (canContracts) api<{ open: number }>('/staff/contracts/watch/count').then((r) => setWatchN(r.open)).catch(() => {}); }, [canContracts, pathname]);
  if (!me) return null;
  const product = me.tenant.branding.productName ?? 'VendorGate';
  const initials = me.user.name.split(' ').map((s) => s[0]).join('').slice(0, 2).toUpperCase();
  const onb = me.plan?.features.onboarding !== false;
  const collab = onb && (me.plan?.features.collab ?? false);
  const contracts = !!me.contracts?.on && can('contracts.view');
  // Invoices add-on: AP owns supplier invoices and payments (the Purchasing entries give way to it).
  const ap = !!me.invoices?.on && (can('invoices.view') || can('invoices.manage'));

  const keep = (items: L[]) => items.filter((i) => i.show).map(({ show: _s, ...l }) => l);
  const group = (key: string, label: string, icon: string, items: L[]): FrameGroup | null => { const k = keep(items); return k.length ? { key, label, icon, items: k } : null; };
  const entries = [
    ...keep([
      { to: '/staff/dashboard', label: 'Dashboard', icon: 'dashboard', show: onb && can('reports.view') },
      { to: '/staff/ask', label: `Ask ${product}`, icon: 'ask', tag: 'AI', show: onb && can('vendors.view') && me.tenant.settings.askAi !== false },
    ]),
    group('vendors', 'Vendors', 'vendors', [
      { to: '/staff/vendors', label: 'All vendors', icon: 'vendors', end: true, show: onb && can('vendors.view') },
      { to: '/staff/applications', label: 'Applications', icon: 'apply', count: applications || undefined, countLabel: 'waiting for review', show: onb && can('vendors.create') },
      { to: '/staff/queue', label: 'My approvals', icon: 'approvals', show: onb && can('vendors.view') },
      { to: '/staff/changes', label: 'Change requests', icon: 'changes', show: onb && can('vendors.view') },
      { to: '/staff/scorecards', label: 'Scorecards', icon: 'scorecard', show: onb && can('vendors.view') },
      { to: '/staff/risk', label: 'Risk', icon: 'risk', show: onb && can('vendors.view') },
      { to: '/staff/actions', label: 'Corrective actions', icon: 'actions', show: onb && can('vendors.view') },
    ]),
    group('purchasing', 'Purchasing', 'orders', [
      { to: '/staff/orders', label: 'Purchase orders', icon: 'orders', show: collab && can('orders.view') },
      { to: '/staff/freight', label: 'Freight', icon: 'jobs', show: collab && can('orders.view') },
      { to: '/staff/invoices', label: 'Supplier invoices', icon: 'invoices', show: collab && !ap && can('orders.view') },
      { to: '/staff/payments', label: 'Payments', icon: 'payments', show: collab && !ap && can('invoices.manage') },
      { to: '/staff/admin/purchasing', label: 'Purchasing setup', icon: 'setup', show: collab && (can('orders.manage') || can('tenant.settings')) },
    ]),
    group('ap', 'Invoices', 'invoices', [
      { to: '/staff/ap/invoices', label: 'All invoices', icon: 'invoices', end: true, show: ap },
      { to: '/staff/ap/inbox', label: 'Email inbox', icon: 'mail', show: ap && !!me.invoices?.emailInbox && (can('invoices.capture') || can('invoices.manage')) },
      { to: '/staff/ap/ready', label: 'Ready for ERP', icon: 'erp', show: ap && (can('invoices.capture') || can('invoices.manage')) },
      { to: '/staff/ap/payments', label: 'Payments', icon: 'payments', show: ap },
      { to: '/staff/parties', label: 'Suppliers', icon: 'parties', show: ap && !contracts },
      { to: '/staff/ap/reports', label: 'Reports', icon: 'reports', show: ap },
    ]),
    group('contracts', 'Contracts', 'contracts', [
      { to: '/staff/contracts', label: 'All contracts', icon: 'contracts', end: true, show: contracts },
      { to: '/staff/parties', label: 'Parties', icon: 'parties', show: contracts },
      { to: '/staff/contract-obligations', label: 'Obligations', icon: 'actions', show: contracts },
      { to: '/staff/contract-watch', label: 'Watch', icon: 'risk', count: watchN || undefined, countLabel: 'waiting for a decision', show: contracts },
      { to: '/staff/contract-reports', label: 'Reports', icon: 'reports', show: contracts },
      { to: '/staff/contract-templates', label: 'Templates', icon: 'agreement', show: contracts },
      { to: '/staff/contract-clauses', label: 'Clause library', icon: 'questionnaire', show: contracts },
      { to: '/staff/contract-migration', label: 'Bring contracts in', icon: 'apply', show: contracts && can('contracts.manage') },
    ]),
    group('sourcing', 'Sourcing', 'sourcing', [
      { to: '/staff/sourcing', label: 'Events', icon: 'sourcing', end: true, show: onb && !!me.sourcing?.on && can('sourcing.view') },
    ]),
    ...keep([{ to: '/staff/reports', label: 'Reports', icon: 'reports', show: onb && can('reports.view') }]),
    group('admin', 'Administration', 'config', [
      { to: '/staff/admin/users', label: 'Users', icon: 'users', show: can('users.manage') },
      { to: '/staff/admin/roles', label: 'Roles', icon: 'roles', show: can('users.manage') },
      { to: '/staff/admin/config', label: 'Configuration', icon: 'config', show: onb && can('config.manage') },
      { to: '/staff/admin/agreements', label: 'Agreements', icon: 'agreement', show: onb && can('config.manage') },
      { to: '/staff/admin/questionnaires', label: 'Questionnaires', icon: 'questionnaire', show: onb && can('config.manage') },
      { to: '/staff/admin/sourcing', label: 'Sourcing', icon: 'sourcing', show: can('tenant.settings') && !!me.plan?.features.sourcing },
      { to: '/staff/admin/contracts', label: 'Contracts', icon: 'contracts', show: can('tenant.settings') && !!me.plan?.features.contracts },
      { to: '/staff/admin/invoices', label: 'Invoices', icon: 'invoices', show: can('tenant.settings') && !!me.plan?.features.invoices },
      { to: '/staff/admin/invoice-codes', label: 'Invoice code lists', icon: 'setup', show: !!me.invoices?.on && (can('tenant.settings') || can('invoices.manage')) },
      { to: '/staff/admin/workspace', label: 'Workspace', icon: 'workspace', show: can('tenant.settings') },
      { to: '/staff/admin/sign-in', label: 'Sign-in & SSO', icon: 'signin', show: can('tenant.settings') },
      { to: '/staff/admin/integrations', label: 'Integrations', icon: 'integrations', show: can('tenant.settings') },
      { to: '/staff/admin/erp', label: 'ERP integration', icon: 'erp', show: (onb || !!me.invoices?.on) && can('tenant.settings') },
      { to: '/staff/admin/help-topics', label: 'Help topics', icon: 'help', show: can('tenant.settings') },
      { to: '/staff/admin/billing', label: 'Billing', icon: 'billing', show: can('tenant.settings') && !me.support && me.deployment !== 'onprem' },
      { to: '/staff/admin/licence', label: 'Licence', icon: 'billing', show: can('tenant.settings') && me.deployment === 'onprem' },
      { to: '/staff/admin/audit', label: 'Audit log', icon: 'audit', show: can('audit.view') },
      { to: '/staff/mailbox', label: 'Mailbox', icon: 'mail', show: me.devMailbox, tag: 'dev' },
    ]),
  ].filter(Boolean) as FrameEntry[];

  return (
    <AppFrame
      prefsKey="vg.nav2"
      logoUrl={me.tenant.branding.logoUrl}
      product={product}
      workspace={me.tenant.name}
      entries={entries}
      search={onb && can('vendors.view') && me.tenant.settings.askAi !== false ? <AskBox /> : undefined}
      navLabel="Navigation"
      menuLabels={{ open: 'Open menu', close: 'Close menu', collapse: 'Collapse sidebar', expand: 'Expand sidebar' }}
      actions={<>
        <button className="af-hbtn" onClick={() => openHelp()} title="Help (F1)" aria-label="Help"><NavIcon name="help" size={18} /></button>
        <button className="af-hbtn" onClick={async () => { await signOut(); nav('/login'); }} title="Sign out" aria-label="Sign out"><NavIcon name="logout" size={18} /></button>
      </>}
      user={{ initials, name: me.user.name, role: me.roles.map((r) => r.name).join(', ') || 'No role', to: '/staff/account', title: 'Your account' }}
      sideFoot={<PoweredBy />}
    >
      {me.support && (
        <div className="support-bar" role="status">
          <span><strong>Support access (read-only)</strong> by {me.support.by} — ends {new Date(me.support.endsAt).toLocaleTimeString(loc(), { hour: '2-digit', minute: '2-digit' })}{me.support.reason ? ` · “${me.support.reason}”` : ''}</span>
          <button className="btn btn-sm btn-secondary" onClick={async () => { await signOut(); window.location.href = '/platform/tenants'; }}>End support access</button>
        </div>
      )}
      {!me.support && me.deployment !== 'onprem' && me.plan?.key === 'trial' && me.plan.trialEndsAt && <TrialBar endsAt={me.plan.trialEndsAt} expired={me.plan.trialExpired} />}
      {me.licence?.message && <div className={`trial-bar ${me.licence.readOnly ? 'ended' : ''}`} role="status">{me.licence.message}{can('tenant.settings') && <> <Link to="/staff/admin/licence">Licence</Link></>}</div>}
      <Outlet />
    </AppFrame>
  );
}

function TrialBar({ endsAt, expired }: { endsAt: string; expired: boolean }) {
  const days = Math.ceil((new Date(endsAt).getTime() - Date.now()) / 86_400_000);
  if (!expired && days > 7) return <div className="trial-bar quiet">Free trial · {days} days left · <Link to="/staff/admin/billing">Choose a plan</Link></div>;
  return (
    <div className={`trial-bar ${expired ? 'ended' : ''}`} role="status">
      {expired ? <>Your free trial has ended. You can still see everything, but adding vendors and users is paused. <Link to="/staff/admin/billing">Choose a plan</Link>.</>
        : <>Your free trial ends {days <= 1 ? 'tomorrow' : `in ${days} days`}. <Link to="/staff/admin/billing">Choose a plan</Link> to keep everything as it is.</>}
    </div>
  );
}
