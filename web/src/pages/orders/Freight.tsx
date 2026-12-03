/**
 * Purchasing → Freight: enquiries to forwarders on Quayly, their quotations (compare and accept one option), and what
 * came back (BL / AWB, freight invoices). Server: routes/freight.ts (services/freight/enquiries.ts, inbound.ts).
 */
import { useEffect, useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { Badge } from '@integrata/ui';
import { api } from '../../lib/api';
import { useSession } from '../../lib/session';
import { fmtDate, fmtDateTime } from '../../lib/format';
import { Alert, Empty, Modal } from '../../components/ui';
import { ENQUIRY_STATUS, FreightInvoices, MODE_LABEL, TransportDocs, type EnquiryRow } from '../../orders/freight';

type Money = { amount: string; currency: string };
interface Option { index: number; label: string; mode: string | null; transitDays: number | null; sections: { name: string; charges: { description: string; basis: string | null; quantity: number | null; rate: Money | null; amount: Money }[]; subtotal: Money }[]; tax: Money | null; total: Money }
interface Quotation { id: string; number: string; currency: string; validUntil: string | null; terms: string | null; options: Option[]; status: string; acceptedOption: number | null; acceptedByName: string | null; acceptedAt: string | null; receivedAt: string; file: { fileName: string } | null }
interface Detail {
  enquiry: { id: string; number: string; status: string; mode: string | null; incoterms: string | null; origin: Place; destination: Place; readyDate: string | null; deliverBy: string | null; quoteBy: string | null; notes: string | null; cancelReason: string | null; requestedByName: string; createdAt: string;
    cargo: { commodity: string | null; packages: number | null; packageType?: string | null; grossWeightKg: number | null; volumeCbm: number | null; containers: { type: string; count: number }[]; dangerousGoods: boolean } };
  forwarder: { id: string; name: string } | null; orders: { id: string; poNumber: string }[]; quotations: Quotation[]; transportDocuments: any[]; freightInvoices: any[];
}
interface Place { name: string; port?: string | null; city?: string | null; country?: string | null }
const amount = (m: Money) => `${m.currency} ${Number(m.amount).toLocaleString('en-IN', { minimumFractionDigits: 2 })}`;
const placeText = (p: Place) => [p.name, p.city, p.country].filter(Boolean).join(', ') + (p.port ? ` (${p.port})` : '');

export function FreightList() {
  const [rows, setRows] = useState<EnquiryRow[]>();
  const [error, setError] = useState<string>();
  const [status, setStatus] = useState('');
  useEffect(() => { api<{ rows: EnquiryRow[] }>(`/freight/enquiries${status ? `?status=${status}` : ''}`).then((r) => setRows(r.rows)).catch((e) => setError(e.message)); }, [status]);
  return (
    <div className="page">
      <header className="page-head"><div><h1>Freight</h1><p className="muted">Freight rates you asked your forwarders for, and their answers. Ask from a purchase order’s page.</p></div></header>
      {error && <Alert kind="error">{error}</Alert>}
      <div className="toolbar"><select aria-label="Status" value={status} onChange={(e) => setStatus(e.target.value)}><option value="">All</option>{Object.entries(ENQUIRY_STATUS).map(([k, v]) => <option key={k} value={k}>{v.label}</option>)}</select></div>
      {!rows ? <div className="spinner" /> : rows.length ? (
        <section className="card"><table className="table"><thead><tr><th>Enquiry</th><th>Orders</th><th>Forwarder</th><th>Route</th><th>Ready</th><th>Status</th></tr></thead>
          <tbody>{rows.map((r) => <tr key={r.id}><td><Link className="mono" to={`/staff/freight/${r.id}`}>{r.number}</Link><div className="muted small">{fmtDate(r.createdAt)} · {r.requestedBy}</div></td>
            <td className="small">{r.orders.join(', ')}</td><td>{r.forwarder}</td><td className="small">{r.origin} → {r.destination}{r.mode ? <div className="muted">{MODE_LABEL[r.mode]}</div> : null}</td>
            <td className="small nowrap">{fmtDate(r.readyDate)}</td><td><Badge tone={ENQUIRY_STATUS[r.status]?.tone}>{ENQUIRY_STATUS[r.status]?.label ?? r.status}</Badge></td></tr>)}</tbody></table></section>
      ) : <Empty>No freight enquiries yet. Open a purchase order and choose “Ask for freight rates”.</Empty>}
    </div>
  );
}

/** The enquiry form for one or more orders (?po=…), started from the orders and the supplier's readiness notice. */
export function FreightNew() {
  const [sp] = useSearchParams();
  const nav = useNavigate();
  const poIds = sp.getAll('po');
  const [d, setD] = useState<any>();
  const [forwarders, setForwarders] = useState<{ id: string; name: string }[]>([]);
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    api<{ draft: any; forwarders: { id: string; name: string }[] }>(`/freight/enquiries/draft?poIds=${poIds.join(',')}`)
      .then((r) => { setForwarders(r.forwarders); setD({ ...r.draft, forwarderId: r.forwarders.length === 1 ? r.forwarders[0].id : '', mode: '', quoteBy: '', notes: '', cargo: { ...r.draft.cargo, containers: r.draft.cargo.containers.length ? r.draft.cargo.containers : [{ type: '40HC', count: 1 }] } }); })
      .catch((e) => setError(e.message));
  }, [sp]); // eslint-disable-line react-hooks/exhaustive-deps
  if (error && !d) return <div className="page"><Alert kind="error">{error}</Alert></div>;
  if (!d) return <div className="page"><div className="spinner" /></div>;
  const set = (patch: object) => setD({ ...d, ...patch });
  const place = (k: 'origin' | 'destination', f: string) => (e: React.ChangeEvent<HTMLInputElement>) => set({ [k]: { ...d[k], [f]: e.target.value } });
  const cargo = (f: string, num = false) => (e: React.ChangeEvent<HTMLInputElement>) => set({ cargo: { ...d.cargo, [f]: num ? (e.target.value === '' ? null : Number(e.target.value)) : e.target.value } });
  async function send() {
    setBusy(true); setError(undefined);
    try {
      const r = await api<{ enquiry: { id: string } }>('/freight/enquiries', { body: {
        ...d, mode: d.mode || null, quoteBy: d.quoteBy ? new Date(d.quoteBy).toISOString() : null, readyDate: d.readyDate || null, deliverBy: d.deliverBy || null,
        cargo: { ...d.cargo, containers: d.mode === 'FCL' || !d.mode ? d.cargo.containers.filter((c: any) => c.type && c.count > 0) : [] } } });
      nav(`/staff/freight/${r.enquiry.id}`);
    } catch (e: any) { setError(e.message); setBusy(false); }
  }
  return (
    <div className="page">
      <Link to={poIds.length === 1 ? `/staff/orders/${poIds[0]}` : '/staff/freight'} className="back">← Back</Link>
      <header className="page-head"><div><h1>Ask for freight rates</h1><p className="muted">Purchase order {d.poNumbers.join(', ')}{d.incoterms ? ` · ${d.incoterms}` : ''}. The forwarder gets this straight away and answers here.</p></div></header>
      {d.readiness ? <Alert kind="info">Started from the supplier’s readiness notice {d.readiness.number} (ready {fmtDate(d.readiness.readyDate)}).</Alert> : <Alert kind="warning">The supplier hasn’t sent a readiness notice yet, so the ready date and cargo are your estimate.</Alert>}
      {error && <Alert kind="error">{error}</Alert>}
      {!forwarders.length && <Alert kind="warning">No forwarder is connected. An administrator connects one under Administration → Integrations → Freight forwarders.</Alert>}
      <section className="card pad">
        <div className="field-grid">
          <div className="field"><label htmlFor="fe-fwd">Forwarder</label><select id="fe-fwd" value={d.forwarderId} onChange={(e) => set({ forwarderId: e.target.value })}><option value="">Choose…</option>{forwarders.map((f) => <option key={f.id} value={f.id}>{f.name}</option>)}</select></div>
          <div className="field"><label htmlFor="fe-mode">Mode</label><select id="fe-mode" value={d.mode} onChange={(e) => set({ mode: e.target.value })}><option value="">Let the forwarder suggest</option>{Object.entries(MODE_LABEL).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select></div>
          <div className="field"><label htmlFor="fe-inco">Incoterms</label><input id="fe-inco" value={d.incoterms ?? ''} onChange={(e) => set({ incoterms: e.target.value })} /></div>
          <div className="field"><label htmlFor="fe-quote">Quotation wanted by</label><input id="fe-quote" type="datetime-local" value={d.quoteBy} onChange={(e) => set({ quoteBy: e.target.value })} /></div>
        </div>
        <h4>From</h4>
        <div className="field-grid">
          <div className="field"><label htmlFor="fe-o-name">Pickup place</label><input id="fe-o-name" value={d.origin.name} onChange={place('origin', 'name')} /></div>
          <div className="field"><label htmlFor="fe-o-city">City</label><input id="fe-o-city" value={d.origin.city ?? ''} onChange={place('origin', 'city')} /></div>
          <div className="field"><label htmlFor="fe-o-country">Country</label><input id="fe-o-country" value={d.origin.country ?? ''} onChange={place('origin', 'country')} /></div>
          <div className="field"><label htmlFor="fe-o-port">Port or airport (code)</label><input id="fe-o-port" value={d.origin.port ?? ''} onChange={place('origin', 'port')} placeholder="e.g. CNNGB" /></div>
        </div>
        <h4>To</h4>
        <div className="field-grid">
          <div className="field"><label htmlFor="fe-d-name">Delivery place</label><input id="fe-d-name" value={d.destination.name} onChange={place('destination', 'name')} /></div>
          <div className="field"><label htmlFor="fe-d-city">City</label><input id="fe-d-city" value={d.destination.city ?? ''} onChange={place('destination', 'city')} /></div>
          <div className="field"><label htmlFor="fe-d-country">Country</label><input id="fe-d-country" value={d.destination.country ?? ''} onChange={place('destination', 'country')} /></div>
          <div className="field"><label htmlFor="fe-d-port">Port or airport (code)</label><input id="fe-d-port" value={d.destination.port ?? ''} onChange={place('destination', 'port')} placeholder="e.g. INMAA" /></div>
        </div>
        <h4>Cargo and dates</h4>
        <div className="field-grid">
          <div className="field"><label htmlFor="fe-ready">Ready</label><input id="fe-ready" type="date" value={d.readyDate ?? ''} onChange={(e) => set({ readyDate: e.target.value })} /></div>
          <div className="field"><label htmlFor="fe-by">Needed by</label><input id="fe-by" type="date" value={d.deliverBy ?? ''} onChange={(e) => set({ deliverBy: e.target.value })} /></div>
          <div className="field"><label htmlFor="fe-com">Commodity</label><input id="fe-com" value={d.cargo.commodity ?? ''} onChange={cargo('commodity')} /></div>
          <div className="field"><label htmlFor="fe-hs">HS code</label><input id="fe-hs" value={d.cargo.hsCode ?? ''} onChange={cargo('hsCode')} /></div>
          <div className="field"><label htmlFor="fe-pkg">Packages</label><input id="fe-pkg" type="number" min={0} value={d.cargo.packages ?? ''} onChange={cargo('packages', true)} /></div>
          <div className="field"><label htmlFor="fe-kg">Gross weight (kg)</label><input id="fe-kg" type="number" min={0} step="any" value={d.cargo.grossWeightKg ?? ''} onChange={cargo('grossWeightKg', true)} /></div>
          <div className="field"><label htmlFor="fe-cbm">Volume (cbm)</label><input id="fe-cbm" type="number" min={0} step="any" value={d.cargo.volumeCbm ?? ''} onChange={cargo('volumeCbm', true)} /></div>
        </div>
        {(d.mode === 'FCL' || !d.mode) && <div className="field"><label>Containers</label>
          {d.cargo.containers.map((c: any, i: number) => <div key={i} className="key-row">
            <select aria-label="Container type" value={c.type} onChange={(e) => set({ cargo: { ...d.cargo, containers: d.cargo.containers.map((x: any, j: number) => (j === i ? { ...x, type: e.target.value } : x)) } })}>{['20GP', '40GP', '40HC', '20RF', '40RF', '20OT', '40OT', '40FR'].map((x) => <option key={x}>{x}</option>)}</select>
            <input aria-label="How many" type="number" min={1} style={{ width: 80 }} value={c.count} onChange={(e) => set({ cargo: { ...d.cargo, containers: d.cargo.containers.map((x: any, j: number) => (j === i ? { ...x, count: Number(e.target.value) } : x)) } })} />
            <button className="link-btn small" onClick={() => set({ cargo: { ...d.cargo, containers: d.cargo.containers.filter((_: any, j: number) => j !== i) } })}>Remove</button></div>)}
          <button className="link-btn small" onClick={() => set({ cargo: { ...d.cargo, containers: [...d.cargo.containers, { type: '40HC', count: 1 }] } })}>+ Add container</button></div>}
        <label className="check-item"><input type="checkbox" checked={d.cargo.dangerousGoods} onChange={(e) => set({ cargo: { ...d.cargo, dangerousGoods: e.target.checked } })} /><span>Dangerous goods</span></label>
        <div className="field"><label htmlFor="fe-notes">Notes for the forwarder</label><textarea id="fe-notes" rows={2} maxLength={2000} value={d.notes} onChange={(e) => set({ notes: e.target.value })} /></div>
        <div className="head-actions"><button className="btn btn-primary" disabled={busy || !d.forwarderId || !d.origin.name || !d.destination.name} onClick={send}>{busy ? 'Sending…' : 'Send to the forwarder'}</button></div>
      </section>
    </div>
  );
}

export function FreightDetail() {
  const { id = '' } = useParams();
  const { can } = useSession();
  const [d, setD] = useState<Detail>();
  const [error, setError] = useState<string>();
  const [accept, setAccept] = useState<{ q: Quotation; option: number } | null>(null);
  const [cancel, setCancel] = useState(false);
  const load = () => api<Detail>(`/freight/enquiries/${id}`).then(setD).catch((e) => setError(e.message));
  useEffect(() => { load(); }, [id]); // eslint-disable-line react-hooks/exhaustive-deps
  if (error && !d) return <div className="page"><Alert kind="error">{error}</Alert></div>;
  if (!d) return <div className="page"><div className="spinner" /></div>;
  const e = d.enquiry;
  const open = d.quotations.filter((q) => q.status === 'RECEIVED');
  const shown = d.quotations.filter((q) => q.status !== 'SUPERSEDED');
  const manage = can('orders.manage');
  const c = e.cargo;
  return (
    <div className="page">
      <Link to="/staff/freight" className="back">← Freight</Link>
      <header className="page-head">
        <div><h1><span className="mono-num">{e.number}</span> <Badge tone={ENQUIRY_STATUS[e.status]?.tone}>{ENQUIRY_STATUS[e.status]?.label ?? e.status}</Badge></h1>
          <p className="muted">{d.forwarder?.name} · {d.orders.map((o, i) => <span key={o.id}>{i ? ', ' : ''}<Link to={`/staff/orders/${o.id}`}>PO {o.poNumber}</Link></span>)} · asked by {e.requestedByName} {fmtDateTime(e.createdAt)}</p></div>
        {manage && ['REQUESTED', 'QUOTED'].includes(e.status) && <div className="head-actions"><button className="btn btn-ghost" onClick={() => setCancel(true)}>Cancel enquiry</button></div>}
      </header>
      {error && <Alert kind="error">{error}</Alert>}
      {e.status === 'CANCELLED' && <Alert kind="info">Cancelled: {e.cancelReason}</Alert>}
      {e.status === 'REQUESTED' && <Alert kind="info">Waiting for {d.forwarder?.name}’s quotation{e.quoteBy ? ` (wanted by ${fmtDateTime(e.quoteBy)})` : ''}. You’ll get an email when it arrives.</Alert>}

      <div className="detail-grid">
        <div>
          {shown.length > 0 && <section className="card section-card">
            <div className="toolbar"><h3>Quotations</h3>{open.length > 0 && <span className="muted small">Choose an option to accept — the forwarder then opens the job and books.</span>}</div>
            {shown.map((q) => (
              <div key={q.id} className="pad">
                <div className="toolbar"><div><strong className="mono">{q.number}</strong> <span className="muted small">received {fmtDateTime(q.receivedAt)}{q.validUntil ? ` · valid until ${fmtDate(q.validUntil)}` : ''}</span></div>
                  {q.file && <a className="link-btn small" href={`/api/freight/files/quotation/${q.id}`} target="_blank" rel="noreferrer">PDF</a>}</div>
                <div className="field-grid">{q.options.map((o) => {
                  const chosen = q.status === 'ACCEPTED' && q.acceptedOption === o.index;
                  return (
                    <div key={o.index} className={`card pad ${chosen ? 'card-selected' : ''}`}>
                      <div className="toolbar"><strong>{o.label}</strong>{chosen && <Badge tone="success">Accepted</Badge>}</div>
                      <div className="muted small">{o.mode ? MODE_LABEL[o.mode] : ''}{o.transitDays ? ` · ${o.transitDays} days in transit` : ''}</div>
                      <table className="table static compact"><tbody>{o.sections.map((s) => <tr key={s.name}><td className="small">{s.name}<div className="muted">{s.charges.map((ch) => ch.description).join(', ')}</div></td><td className="num nowrap">{amount(s.subtotal)}</td></tr>)}
                        {o.tax && <tr><td className="small">Tax</td><td className="num">{amount(o.tax)}</td></tr>}
                        <tr><td><strong>Total</strong></td><td className="num nowrap"><strong>{amount(o.total)}</strong></td></tr></tbody></table>
                      {manage && q.status === 'RECEIVED' && e.status === 'QUOTED' && <button className="btn btn-primary btn-sm" onClick={() => setAccept({ q, option: o.index })}>Accept {o.label}</button>}
                    </div>);
                })}</div>
                {q.terms && <p className="muted small">{q.terms}</p>}
                {q.status === 'ACCEPTED' && <p className="small">Accepted by {q.acceptedByName} {fmtDateTime(q.acceptedAt)}</p>}
                {q.status === 'NOT_CHOSEN' && <p className="muted small">Not chosen.</p>}
              </div>))}
          </section>}
          {d.transportDocuments.length > 0 && <section className="card section-card"><div className="toolbar"><h3>BL / AWB</h3></div><TransportDocs docs={d.transportDocuments} /></section>}
          {d.freightInvoices.length > 0 && <section className="card section-card"><div className="toolbar"><h3>Freight invoices</h3></div><FreightInvoices rows={d.freightInvoices} /></section>}
        </div>
        <aside className="side-col"><section className="card pad">
          <h3 className="card-title">What was asked</h3>
          <dl className="facts small">
            <dt>From</dt><dd>{placeText(e.origin)}</dd><dt>To</dt><dd>{placeText(e.destination)}</dd>
            <dt>Mode</dt><dd>{e.mode ? MODE_LABEL[e.mode] : 'Forwarder to suggest'}{e.incoterms ? ` · ${e.incoterms}` : ''}</dd>
            <dt>Ready</dt><dd>{fmtDate(e.readyDate)}{e.deliverBy ? ` · needed by ${fmtDate(e.deliverBy)}` : ''}</dd>
            <dt>Cargo</dt><dd>{[c.commodity, c.packages ? `${c.packages} ${c.packageType ?? 'packages'}` : null, c.grossWeightKg ? `${c.grossWeightKg} kg` : null, c.volumeCbm ? `${c.volumeCbm} cbm` : null].filter(Boolean).join(' · ')}
              {c.containers.length > 0 && <div>{c.containers.map((x) => `${x.count} × ${x.type}`).join(', ')}</div>}{c.dangerousGoods && <div>Dangerous goods</div>}</dd>
          </dl>
          {e.notes && <p className="small muted">“{e.notes}”</p>}
        </section></aside>
      </div>

      {accept && <Modal title={`Accept ${accept.q.options.find((o) => o.index === accept.option)?.label} of ${accept.q.number}?`} onClose={() => setAccept(null)}
        footer={<><button className="btn btn-ghost" onClick={() => setAccept(null)}>Cancel</button><button className="btn btn-primary" onClick={async () => { try { setD(await api<Detail>(`/freight/quotations/${accept.q.id}/accept`, { body: { option: accept.option } })); setAccept(null); } catch (x: any) { setError(x.message); setAccept(null); } }}>Accept</button></>}>
        <p>{d.forwarder?.name} is told straight away and opens the job. The other options and quotations for this enquiry are closed.</p>
        <p><strong>{amount(accept.q.options.find((o) => o.index === accept.option)!.total)}</strong></p>
      </Modal>}
      {cancel && <CancelModal onClose={() => setCancel(false)} onConfirm={async (reason) => { try { await api(`/freight/enquiries/${e.id}/cancel`, { body: { reason } }); setCancel(false); load(); } catch (x: any) { setError(x.message); setCancel(false); } }} />}
    </div>
  );
}

function CancelModal({ onClose, onConfirm }: { onClose: () => void; onConfirm: (reason: string) => void }) {
  const [reason, setReason] = useState('');
  return (
    <Modal title="Cancel this freight enquiry?" onClose={onClose} footer={<><button className="btn btn-ghost" onClick={onClose}>Keep it</button><button className="btn btn-danger" disabled={reason.trim().length < 3} onClick={() => onConfirm(reason.trim())}>Cancel enquiry</button></>}>
      <p>The forwarder is told straight away.</p>
      <div className="field"><label htmlFor="fe-reason">Why?</label><input id="fe-reason" value={reason} onChange={(e) => setReason(e.target.value)} placeholder="e.g. The supplier will ship CIF" /></div>
    </Modal>
  );
}
