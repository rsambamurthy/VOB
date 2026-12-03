/**
 * Administration → Integrations → Freight forwarders: a C&F agent on Quayly, connected both ways. Their Quayly address and
 * secret receive purchase orders, shipment and readiness notices, and your freight enquiries; your address and secret
 * (shown once) receive their quotations, BL / AWB and freight invoices. Server: routes/freight.ts (services/freight/forwarders.ts).
 */
import { useCallback, useEffect, useState } from 'react';
import { Badge } from '@integrata/ui';
import { api } from '../lib/api';
import { fmtDateTime } from '../lib/format';
import { Alert, Empty, Modal } from './ui';

interface Forwarder { id: string; name: string; active: boolean; lastEventAt: string | null; inboundAddress: string; party: { id: string; code: string; name: string } | null; endpoint: { url: string; active: boolean } | null; inboundSecret?: string }
interface Party { id: string; code: string; name: string }

export function ForwardersCard() {
  const [data, setData] = useState<{ forwarders: Forwarder[]; parties: Party[] }>();
  const [edit, setEdit] = useState<{ id?: string; name: string; url: string; secret: string; partyId: string } | null>(null);
  const [shown, setShown] = useState<{ name: string; address: string; secret: string }>();
  const [msg, setMsg] = useState<{ kind: 'success' | 'error'; text: string }>();
  const load = useCallback(() => api<{ forwarders: Forwarder[]; parties: Party[] }>('/admin/forwarders').then(setData).catch((e) => setMsg({ kind: 'error', text: e.message })), []);
  useEffect(() => { load(); }, [load]);
  const fail = (e: any) => setMsg({ kind: 'error', text: e.message });

  async function save() {
    if (!edit) return;
    try {
      if (edit.id) await api(`/admin/forwarders/${edit.id}`, { method: 'PATCH', body: { name: edit.name, partyId: edit.partyId || null, ...(edit.url ? { url: edit.url } : {}) } });
      else {
        const r = await api<Forwarder>('/admin/forwarders', { body: { name: edit.name, url: edit.url.trim(), secret: edit.secret.trim(), partyId: edit.partyId || null } });
        setShown({ name: r.name, address: r.inboundAddress, secret: r.inboundSecret! });
      }
      setEdit(null); setMsg(undefined); load();
    } catch (e) { fail(e); }
  }

  return (
    <section className="card section-card" id="forwarders">
      <div className="toolbar"><div><h3>Freight forwarders</h3>
        <p className="muted small">C&amp;F agents on Quayly. Once connected they see your purchase orders and the suppliers’ readiness notices as soon as they happen, you can ask them for freight rates from an order, and their quotations, BL / AWB and freight invoices come straight back here.</p></div>
        <button className="btn btn-primary btn-sm" onClick={() => setEdit({ name: '', url: '', secret: '', partyId: '' })}>Connect a forwarder</button></div>
      {msg && <div className="pad"><Alert kind={msg.kind}>{msg.text}</Alert></div>}
      {shown && <div className="pad"><Alert kind="success"><strong>Give these to {shown.name} — the secret won’t be shown again.</strong> In their Quayly: Administration → Integrations → your company → Replies.
        <div className="key-row"><span className="small muted">Address</span><span className="icode break">{shown.address}</span><button className="btn btn-secondary btn-sm" onClick={() => navigator.clipboard?.writeText(shown.address)}>Copy</button></div>
        <div className="key-row"><span className="small muted">Secret</span><span className="icode break">{shown.secret}</span><button className="btn btn-secondary btn-sm" onClick={() => navigator.clipboard?.writeText(shown.secret)}>Copy</button><button className="btn btn-ghost btn-sm" onClick={() => setShown(undefined)}>Done</button></div></Alert></div>}
      {data?.forwarders.length ? (
        <table className="table static"><thead><tr><th>Forwarder</th><th>Their replies come to</th><th>Last reply</th><th>Status</th><th /></tr></thead>
          <tbody>{data.forwarders.map((f) => (
            <tr key={f.id} className={f.active ? '' : 'muted'}>
              <td>{f.name}<div className="muted small">{f.party ? `Invoices filed to ${f.party.name} (${f.party.code})` : 'No supplier chosen — freight invoices are kept but not filed'}</div></td>
              <td className="mono small break">{f.inboundAddress}</td>
              <td className="small">{f.lastEventAt ? fmtDateTime(f.lastEventAt) : 'None yet'}</td>
              <td>{f.active ? <Badge tone="success">On</Badge> : <Badge>Off</Badge>}</td>
              <td className="actions nowrap">
                <button className="link-btn small" onClick={() => navigator.clipboard?.writeText(f.inboundAddress)}>Copy address</button>{' · '}
                <button className="link-btn small" onClick={() => setEdit({ id: f.id, name: f.name, url: '', secret: '', partyId: f.party?.id ?? '' })}>Edit</button>{' · '}
                <button className="link-btn small" onClick={async () => { try { const r = await api<{ inboundSecret: string }>(`/admin/forwarders/${f.id}/secret`, { method: 'POST' }); setShown({ name: f.name, address: f.inboundAddress, secret: r.inboundSecret }); } catch (e) { fail(e); } }}>New secret</button>{' · '}
                <button className="link-btn small" onClick={async () => { try { await api(`/admin/forwarders/${f.id}`, { method: 'PATCH', body: { active: !f.active } }); load(); } catch (e) { fail(e); } }}>{f.active ? 'Switch off' : 'Switch on'}</button>
              </td>
            </tr>))}</tbody></table>
      ) : data && <Empty>No forwarders connected.</Empty>}

      {edit && data && <Modal title={edit.id ? `Edit “${edit.name}”` : 'Connect a freight forwarder'} onClose={() => setEdit(null)}
        footer={<><button className="btn btn-ghost" onClick={() => setEdit(null)}>Cancel</button><button className="btn btn-primary" disabled={!edit.name.trim() || (!edit.id && (!edit.url.trim() || !edit.secret.trim()))} onClick={save}>{edit.id ? 'Save' : 'Connect'}</button></>}>
        <div className="field"><label htmlFor="fw-name">Name</label><input id="fw-name" value={edit.name} onChange={(e) => setEdit({ ...edit, name: e.target.value })} placeholder="e.g. Harbour Freight" /></div>
        <div className="field"><label htmlFor="fw-url">{edit.id ? 'New Quayly address (only to change it)' : 'Their Quayly address'}</label><input id="fw-url" value={edit.url} onChange={(e) => setEdit({ ...edit, url: e.target.value })} placeholder="https://…/api/v1/inbound/vendorgate/…" />
          <div className="field-help">The forwarder connects you in their Quayly (Administration → Integrations → Connect a customer) and gives you an address and a signing secret.</div></div>
        {!edit.id && <div className="field"><label htmlFor="fw-secret">Their signing secret</label><input id="fw-secret" value={edit.secret} onChange={(e) => setEdit({ ...edit, secret: e.target.value })} placeholder="whsec_…" autoComplete="off" /></div>}
        <div className="field"><label htmlFor="fw-party">Supplier for their freight invoices</label>
          <select id="fw-party" value={edit.partyId} onChange={(e) => setEdit({ ...edit, partyId: e.target.value })}><option value="">Choose later</option>{data.parties.map((p) => <option key={p.id} value={p.id}>{p.name} ({p.code})</option>)}</select>
          <div className="field-help">From Business Partners. With the Invoices add-on, their freight invoices arrive as drafts for this supplier.</div></div>
      </Modal>}
    </section>
  );
}
