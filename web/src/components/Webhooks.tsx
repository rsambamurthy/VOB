/**
 * Administration → Integrations → Webhooks: signed events to other systems — a C&F agent's Quayly workspace, or the
 * customer's own. Server: routes/webhooks.ts (services/webhooks.ts, envelope and signing from @integrata/api-kit).
 */
import { useCallback, useEffect, useState } from 'react';
import { Badge } from '@integrata/ui';
import { api } from '../lib/api';
import { fmtDateTime } from '../lib/format';
import { Alert, Empty, Modal } from './ui';

interface Endpoint { id: string; name: string; url: string; events: string[]; active: boolean; createdAt: string; secret?: string }
interface Delivery { id: string; event: string; status: string; attempts: number; httpStatus: number | null; error: string | null; nextAttemptAt: string | null; sentAt: string | null; createdAt: string; body: unknown }
interface EventInfo { event: string; label: string }

const STATUS: Record<string, { tone: 'success' | 'warning' | 'error' | 'neutral'; label: string }> = {
  SENT: { tone: 'success', label: 'Sent' }, PENDING: { tone: 'neutral', label: 'Waiting' }, FAILED: { tone: 'warning', label: 'Will retry' }, GAVE_UP: { tone: 'error', label: 'Gave up' },
};

export function WebhooksCard() {
  const [data, setData] = useState<{ endpoints: Endpoint[]; events: EventInfo[] }>();
  const [edit, setEdit] = useState<Partial<Endpoint> | null>(null);
  const [secret, setSecret] = useState<{ name: string; secret: string }>();
  const [log, setLog] = useState<{ ep: Endpoint; rows: Delivery[] }>();
  const [del, setDel] = useState<Endpoint>();
  const [rotate, setRotate] = useState<{ ep: Endpoint; secret: string } | null>(null);
  async function changeSecret() {
    if (!rotate) return;
    try {
      const given = rotate.secret.trim();
      const r = await api<{ secret: string | null }>(`/admin/webhooks/${rotate.ep.id}/secret`, { body: given ? { secret: given } : {} });
      if (r.secret) setSecret({ name: rotate.ep.name, secret: r.secret });
      else setMsg({ kind: 'success', text: `${rotate.ep.name} now uses the receiver’s new secret. Use “Send test” to check it.` });
      setRotate(null);
    } catch (e) { fail(e); }
  }
  const [msg, setMsg] = useState<{ kind: 'success' | 'error'; text: string }>();
  const load = useCallback(() => api<{ endpoints: Endpoint[]; events: EventInfo[] }>('/admin/webhooks').then(setData).catch((e) => setMsg({ kind: 'error', text: e.message })), []);
  useEffect(() => { load(); }, [load]);
  const fail = (e: any) => setMsg({ kind: 'error', text: e.message });
  const label = (ev: string) => data?.events.find((x) => x.event === ev)?.label ?? ev;
  const openLog = async (ep: Endpoint) => { try { setLog({ ep, rows: await api(`/admin/webhooks/${ep.id}/deliveries`) }); } catch (e) { fail(e); } };

  async function save() {
    if (!edit) return;
    try {
      const body = { name: edit.name, url: edit.url, events: edit.events };
      if (edit.id) await api(`/admin/webhooks/${edit.id}`, { method: 'PATCH', body });
      else {
        const r = await api<{ name: string; secret: string | null }>('/admin/webhooks', { body: { ...body, ...(edit.secret?.trim() ? { secret: edit.secret.trim() } : {}) } });
        if (r.secret) setSecret({ name: r.name, secret: r.secret }); else setMsg({ kind: 'success', text: `${r.name} added with the receiver’s signing secret. Use “Send test” to check it.` });
      }
      setEdit(null); setMsg(undefined); load();
    } catch (e) { fail(e); }
  }

  return (
    <section className="card section-card" id="webhooks">
      <div className="toolbar"><div><h3>Webhooks</h3>
        <p className="muted small">Send events to other systems as they happen — for example your own middleware. A C&amp;F agent on Quayly is best connected under Freight forwarders above, which also brings their replies back. Each event is signed (<span className="icode">X-Integrata-Signature</span>) with the endpoint’s secret and retried five times over about 9 hours (after 1 min, 5 min, 30 min, 2 h and 6 h) if the receiver is down.</p></div>
        <button className="btn btn-primary btn-sm" onClick={() => setEdit({ name: '', url: '', events: ['purchase_order.issued'] })}>Add endpoint</button></div>
      {msg && <div className="pad"><Alert kind={msg.kind}>{msg.text}</Alert></div>}
      {secret && <div className="pad"><Alert kind="success"><strong>Signing secret for “{secret.name}” — copy it now, it won’t be shown again.</strong> Paste it into the receiving system.
        <div className="key-row"><span className="icode break">{secret.secret}</span><button className="btn btn-secondary btn-sm" onClick={() => navigator.clipboard?.writeText(secret.secret)}>Copy</button><button className="btn btn-ghost btn-sm" onClick={() => setSecret(undefined)}>Done</button></div></Alert></div>}
      {data?.endpoints.length ? (
        <table className="table static"><thead><tr><th>Name</th><th>Address</th><th>Events</th><th>Status</th><th /></tr></thead>
          <tbody>{data.endpoints.map((ep) => (
            <tr key={ep.id} className={ep.active ? '' : 'muted'}>
              <td>{ep.name}</td><td className="mono small break">{ep.url}</td>
              <td className="small">{ep.events.map(label).join(', ')}</td>
              <td>{ep.active ? <Badge tone="success">On</Badge> : <Badge>Off</Badge>}</td>
              <td className="actions nowrap">
                <button className="link-btn small" onClick={() => openLog(ep)}>Deliveries</button>{' · '}
                <button className="link-btn small" onClick={async () => { try { const r = await api<Delivery>(`/admin/webhooks/${ep.id}/test`, { method: 'POST' }); setMsg(r.status === 'SENT' ? { kind: 'success', text: `Test event delivered to ${ep.name} (HTTP ${r.httpStatus}).` } : { kind: 'error', text: `Test event not delivered: ${r.error}` }); } catch (e) { fail(e); } }}>Send test</button>{' · '}
                <button className="link-btn small" onClick={() => setEdit(ep)}>Edit</button>{' · '}
                <button className="link-btn small" onClick={async () => { try { await api(`/admin/webhooks/${ep.id}`, { method: 'PATCH', body: { active: !ep.active } }); load(); } catch (e) { fail(e); } }}>{ep.active ? 'Switch off' : 'Switch on'}</button>{' · '}
                <button className="link-btn small" onClick={() => setRotate({ ep, secret: '' })}>New secret</button>{' · '}
                <button className="link-btn small danger" onClick={() => setDel(ep)}>Remove</button>
              </td>
            </tr>))}</tbody></table>
      ) : data && <Empty>No webhooks yet.</Empty>}

      {edit && data && <Modal title={edit.id ? `Edit “${edit.name}”` : 'Add a webhook endpoint'} onClose={() => setEdit(null)}
        footer={<><button className="btn btn-ghost" onClick={() => setEdit(null)}>Cancel</button><button className="btn btn-primary" disabled={!edit.name?.trim() || !edit.url?.trim() || !edit.events?.length} onClick={save}>{edit.id ? 'Save' : 'Add endpoint'}</button></>}>
        <div className="field"><label htmlFor="wh-name">Name</label><input id="wh-name" value={edit.name ?? ''} onChange={(e) => setEdit({ ...edit, name: e.target.value })} placeholder="e.g. Quayly — Harbour Freight (C&F agent)" /></div>
        <div className="field"><label htmlFor="wh-url">Address (https)</label><input id="wh-url" value={edit.url ?? ''} onChange={(e) => setEdit({ ...edit, url: e.target.value })} placeholder="https://…" />
          <div className="field-help">For Quayly: the address shown under Administration → Integrations → VendorGate in the agent’s Quayly workspace.</div></div>
        <div className="field" style={{ marginBottom: 4 }}><label htmlFor="wh-events">Events to send</label></div>
        <div id="wh-events" role="group" aria-label="Events to send" style={{ marginBottom: 14 }}>
          {data.events.map((ev) => <label key={ev.event} className="check-item"><input type="checkbox" checked={!!edit.events?.includes(ev.event)}
            onChange={(e) => setEdit({ ...edit, events: e.target.checked ? [...(edit.events ?? []), ev.event] : (edit.events ?? []).filter((x) => x !== ev.event) })} />
            <span>{ev.label}<span className="mono small muted block">{ev.event}</span></span></label>)}
        </div>
        {!edit.id && <div className="field"><label htmlFor="wh-secret">Signing secret (optional)</label><input id="wh-secret" value={edit.secret ?? ''} onChange={(e) => setEdit({ ...edit, secret: e.target.value })} placeholder="whsec_…" autoComplete="off" />
          <div className="field-help">If the receiving system gave you a secret (Quayly does), paste it here. Otherwise leave it empty: one is made for you and shown once.</div></div>}
      </Modal>}

      {log && <Modal title={`Deliveries — ${log.ep.name}`} size="wide" onClose={() => setLog(undefined)}>
        {log.rows.length ? <table className="table static compact"><thead><tr><th>When</th><th>Event</th><th>Result</th><th>Tries</th><th /></tr></thead>
          <tbody>{log.rows.map((d) => <tr key={d.id}>
            <td className="small nowrap">{fmtDateTime(d.createdAt)}</td><td className="mono small">{d.event}</td>
            <td className="small"><Badge tone={STATUS[d.status]?.tone}>{STATUS[d.status]?.label ?? d.status}</Badge>{d.httpStatus ? ` HTTP ${d.httpStatus}` : ''}{d.error && <span className="muted block">{d.error}{d.nextAttemptAt && d.status === 'FAILED' ? ` · next try ${fmtDateTime(d.nextAttemptAt)}` : ''}</span>}</td>
            <td className="small">{d.attempts}</td>
            <td className="actions"><button className="link-btn small" onClick={async () => { try { await api(`/admin/webhooks/deliveries/${d.id}/resend`, { method: 'POST' }); await openLog(log.ep); } catch (e) { fail(e); } }}>Resend</button></td>
          </tr>)}</tbody></table> : <Empty>Nothing sent yet.</Empty>}
      </Modal>}

      {rotate && <Modal title={`New signing secret — ${rotate.ep.name}`} onClose={() => setRotate(null)}
        footer={<><button className="btn btn-ghost" onClick={() => setRotate(null)}>Cancel</button><button className="btn btn-primary" onClick={changeSecret}>{rotate.secret.trim() ? 'Use this secret' : 'Make a new secret'}</button></>}>
        <p>The old secret stops working straight away.</p>
        <div className="field"><label htmlFor="wh-new-secret">The receiver’s new secret (optional)</label><input id="wh-new-secret" value={rotate.secret} onChange={(e) => setRotate({ ...rotate, secret: e.target.value })} placeholder="whsec_…" autoComplete="off" />
          <div className="field-help">If the receiving system made the new secret (Quayly does: Administration → Integrations → New secret), paste it here. Otherwise leave it empty: VendorGate makes one and shows it once, to give to the receiver.</div></div>
      </Modal>}

      {del && <Modal title={`Remove “${del.name}”?`} onClose={() => setDel(undefined)} footer={<><button className="btn btn-ghost" onClick={() => setDel(undefined)}>Cancel</button>
        <button className="btn btn-danger" onClick={async () => { try { await api(`/admin/webhooks/${del.id}`, { method: 'DELETE' }); setDel(undefined); load(); } catch (e) { fail(e); } }}>Remove</button></>}>
        <p>Events stop going to {del.url} straight away, and its delivery log is removed.</p></Modal>}
    </section>
  );
}
