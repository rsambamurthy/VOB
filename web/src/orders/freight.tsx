/**
 * Freight on a purchase order — the supplier's readiness notice (portal, English + Arabic) and the buyer's freight card:
 * readiness notices, freight enquiries to forwarders on Quayly, BL / AWB and freight invoices that came back.
 * Server: routes/collab.ts (supplier readiness) and routes/freight.ts; services/freight/*.
 */
import { useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { Badge } from '@integrata/ui';
import { api } from '../lib/api';
import { fmtDate, fmtDateTime } from '../lib/format';
import { Alert, Modal } from '../components/ui';
import { t } from '../i18n';
import { HijriHint } from '../i18n/dates';
import type { ShipLine } from './collab';

export interface Readiness {
  id: string; number: string; status: 'SUBMITTED' | 'CANCELLED'; readyDate: string; pickup: { name: string | null; city?: string | null; country?: string | null } | null;
  contact: { name: string | null; email?: string | null; phone?: string | null } | null; packages: number | null; packageType: string | null; grossWeightKg: string | null; volumeCbm: string | null;
  dangerousGoods: boolean; notes: string | null; lines: { lineId: string; lineNo: number; quantity: number; uom: string | null }[]; createdByName: string; createdAt: string;
}
const today = () => new Date().toISOString().slice(0, 10);
const cargoText = (r: Readiness) => [r.packages ? `${r.packages} ${r.packageType ?? ''}`.trim() : null, r.grossWeightKg ? `${Number(r.grossWeightKg)} kg` : null, r.volumeCbm ? `${Number(r.volumeCbm)} cbm` : null].filter(Boolean).join(' · ');

/* ---------- Supplier: goods ready ---------- */

export function ReadinessCard({ poId, open, lines, notices, onChanged }: { poId: string; open: boolean; lines: ShipLine[]; notices: Readiness[]; onChanged: (flash: string) => void }) {
  const [modal, setModal] = useState(false);
  const [err, setErr] = useState<string>();
  const current = notices.find((n) => n.status === 'SUBMITTED');
  const canSend = open && lines.some((l) => l.available > 0);
  if (!canSend && !notices.length) return null;
  return (
    <section className="card section-card">
      <div className="toolbar"><div><h3>{t('ready.title')}</h3><p className="muted small">{t('ready.intro')}</p></div>
        {canSend && <button className="btn btn-secondary btn-sm" onClick={() => setModal(true)}>{current ? t('ready.update') : t('ready.send')}</button>}</div>
      {err && <div className="pad"><Alert kind="error">{err}</Alert></div>}
      {notices.length > 0 && (
        <div className="table-wrap"><table className="table static compact">
          <thead><tr><th>{t('ready.colNotice')}</th><th>{t('ready.colReady')}</th><th>{t('ready.colPickup')}</th><th>{t('ready.colCargo')}</th><th>{t('common.status')}</th><th /></tr></thead>
          <tbody>{notices.map((n) => (
            <tr key={n.id} className={n.status === 'CANCELLED' ? 'muted' : ''}>
              <td className="mono nowrap">{n.number}</td><td className="nowrap">{fmtDate(n.readyDate)}</td>
              <td className="small">{[n.pickup?.name, n.pickup?.city].filter(Boolean).join(', ')}{n.contact?.name && <div className="muted">{n.contact.name}</div>}</td>
              <td className="small">{cargoText(n) || '—'}</td>
              <td><span className={`badge sm ${n.status === 'SUBMITTED' ? 'badge-approved' : 'badge-invited'}`}>{t(`ready.${n.status}`)}</span></td>
              <td className="actions">{n.status === 'SUBMITTED' && open && <button className="link-btn small" onClick={async () => { try { await api(`/vendor/collab/orders/${poId}/readiness/${n.id}/cancel`, { method: 'POST' }); onChanged(t('ready.withdrawnFlash', { n: n.number })); } catch (e: any) { setErr(e.message); } }}>{t('ready.withdraw')}</button>}</td>
            </tr>))}</tbody></table></div>
      )}
      {modal && <ReadinessModal poId={poId} lines={lines.filter((l) => l.available > 0)} last={current} onClose={() => setModal(false)} onDone={(n) => { setModal(false); onChanged(t('ready.sentFlash', { n })); }} />}
    </section>
  );
}

function ReadinessModal({ poId, lines, last, onClose, onDone }: { poId: string; lines: ShipLine[]; last?: Readiness; onClose: () => void; onDone: (number: string) => void }) {
  const [q, setQ] = useState<Record<string, string>>(() => Object.fromEntries(lines.map((l) => [l.lineId, String(last?.lines.find((x) => x.lineId === l.lineId)?.quantity ?? l.available)])));
  const [f, setF] = useState({
    readyDate: last?.readyDate ?? today(), pickupName: last?.pickup?.name ?? '', pickupCity: last?.pickup?.city ?? '', pickupCountry: last?.pickup?.country ?? '',
    contactName: last?.contact?.name ?? '', contactEmail: last?.contact?.email ?? '', contactPhone: last?.contact?.phone ?? '',
    packages: last?.packages ? String(last.packages) : '', packageType: last?.packageType ?? '', grossWeightKg: last?.grossWeightKg ? String(Number(last.grossWeightKg)) : '', volumeCbm: last?.volumeCbm ? String(Number(last.volumeCbm)) : '',
    dangerousGoods: last?.dangerousGoods ?? false, notes: last?.notes ?? '',
  });
  const [err, setErr] = useState<string>();
  const [busy, setBusy] = useState(false);
  const set = (k: keyof typeof f) => (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => setF({ ...f, [k]: e.target.value });
  const chosen = lines.filter((l) => Number(q[l.lineId]) > 0);
  async function save() {
    setBusy(true); setErr(undefined);
    try {
      const r = await api<{ number: string }>(`/vendor/collab/orders/${poId}/readiness`, { body: {
        readyDate: f.readyDate, pickup: { name: f.pickupName, city: f.pickupCity || null, country: f.pickupCountry || null }, contact: { name: f.contactName, email: f.contactEmail || null, phone: f.contactPhone || null },
        packages: f.packages ? Number(f.packages) : null, packageType: f.packageType || null, grossWeightKg: f.grossWeightKg ? Number(f.grossWeightKg) : null, volumeCbm: f.volumeCbm ? Number(f.volumeCbm) : null,
        dangerousGoods: f.dangerousGoods, notes: f.notes || null, lines: chosen.map((l) => ({ lineId: l.lineId, quantity: Number(q[l.lineId]) })) } });
      onDone(r.number);
    } catch (e: any) { setErr(e.message); } finally { setBusy(false); }
  }
  return (
    <Modal title={t('ready.modalTitle')} wide onClose={onClose} footer={<><button className="btn btn-ghost" onClick={onClose}>{t('common.cancel')}</button>
      <button className="btn btn-primary" disabled={busy || !chosen.length || !f.readyDate || !f.pickupName.trim() || !f.contactName.trim()} onClick={save}>{busy ? t('common.sending') : t('ready.send')}</button></>}>
      <p className="muted small">{t('ready.modalIntro')}</p>
      {last && <Alert kind="info">{t('ready.replaces', { n: last.number })}</Alert>}
      {err && <Alert kind="error">{err}</Alert>}
      <div className="table-wrap"><table className="table static compact">
        <thead><tr><th>{t('common.line')}</th><th>{t('common.item')}</th><th className="num">{t('ready.colQty')}</th></tr></thead>
        <tbody>{lines.map((l) => (
          <tr key={l.lineId}><td className="mono-num">{l.lineNo}</td><td><div className="strong">{l.description}</div><div className="muted small">{l.itemCode}</div></td>
            <td className="num"><input className="qty-input" type="number" min={0} max={l.available} step="any" aria-label={t('ready.qtyFor', { n: l.lineNo })} value={q[l.lineId] ?? ''} onChange={(e) => setQ({ ...q, [l.lineId]: e.target.value })} /> {l.uom}</td></tr>))}</tbody>
      </table></div>
      <div className="field-grid">
        <div className="field"><label htmlFor="rd-date">{t('ready.readyDate')}</label><input id="rd-date" type="date" value={f.readyDate} onChange={set('readyDate')} /><HijriHint date={f.readyDate} /></div>
        <div className="field"><label htmlFor="rd-place">{t('ready.pickupName')}</label><input id="rd-place" maxLength={200} value={f.pickupName} onChange={set('pickupName')} placeholder={t('ready.pickupPh')} /></div>
        <div className="field"><label htmlFor="rd-city">{t('ready.city')}</label><input id="rd-city" maxLength={100} value={f.pickupCity} onChange={set('pickupCity')} /></div>
        <div className="field"><label htmlFor="rd-country">{t('ready.country')}</label><input id="rd-country" maxLength={60} value={f.pickupCountry} onChange={set('pickupCountry')} /></div>
        <div className="field"><label htmlFor="rd-contact">{t('ready.contact')}</label><input id="rd-contact" maxLength={120} value={f.contactName} onChange={set('contactName')} /></div>
        <div className="field"><label htmlFor="rd-email">{t('ready.email')}</label><input id="rd-email" type="email" maxLength={200} value={f.contactEmail} onChange={set('contactEmail')} /></div>
        <div className="field"><label htmlFor="rd-phone">{t('ready.phone')}</label><input id="rd-phone" maxLength={40} value={f.contactPhone} onChange={set('contactPhone')} /></div>
        <div className="field"><label htmlFor="rd-pkg">{t('ready.packages')}</label><input id="rd-pkg" type="number" min={1} value={f.packages} onChange={set('packages')} /></div>
        <div className="field"><label htmlFor="rd-pkgtype">{t('ready.packageType')}</label><input id="rd-pkgtype" maxLength={40} value={f.packageType} onChange={set('packageType')} placeholder={t('ready.packageTypePh')} /></div>
        <div className="field"><label htmlFor="rd-kg">{t('ready.weight')}</label><input id="rd-kg" type="number" min={0} step="any" value={f.grossWeightKg} onChange={set('grossWeightKg')} /></div>
        <div className="field"><label htmlFor="rd-cbm">{t('ready.volume')}</label><input id="rd-cbm" type="number" min={0} step="any" value={f.volumeCbm} onChange={set('volumeCbm')} /></div>
      </div>
      <label className="check-item"><input type="checkbox" checked={f.dangerousGoods} onChange={(e) => setF({ ...f, dangerousGoods: e.target.checked })} /><span>{t('ready.dg')}</span></label>
      <div className="field"><label htmlFor="rd-notes">{t('ready.notes')}</label><textarea id="rd-notes" rows={2} maxLength={2000} value={f.notes} onChange={set('notes')} /></div>
    </Modal>
  );
}

/* ---------- Buyer: freight on the order ---------- */

interface Doc { id: string; kind?: string; number: string; final?: boolean; carrier: string | null; vessel: string | null; voyage: string | null; flightNo: string | null; etd: string | null; eta: string | null; file: { fileName: string } | null }
interface Inv { id: string; number: string; invoiceDate: string; currency: string; total: string; supplierInvoiceId: string | null; notFiled: string | null; file: { fileName: string } | null }
export interface EnquiryRow { id: string; number: string; status: string; forwarder: string; mode: string | null; origin: string; destination: string; readyDate: string | null; orders: string[]; createdAt: string; requestedBy: string }
export interface OrderFreight { readiness: Readiness[]; enquiries: EnquiryRow[]; transportDocuments: Doc[]; freightInvoices: (Inv & { file: { fileName: string } | null })[]; forwarders: { id: string; name: string }[] }

export const ENQUIRY_STATUS: Record<string, { tone: 'success' | 'warning' | 'error' | 'neutral' | 'info'; label: string }> = {
  REQUESTED: { tone: 'info', label: 'Waiting for quotation' }, QUOTED: { tone: 'warning', label: 'Quotation received' }, ACCEPTED: { tone: 'success', label: 'Accepted' }, CANCELLED: { tone: 'neutral', label: 'Cancelled' },
};
export const MODE_LABEL: Record<string, string> = { FCL: 'Sea, full container', LCL: 'Sea, part load', AIR: 'Air' };

export function FreightCard({ poId, data, canManage }: { poId: string; data: OrderFreight; canManage: boolean }) {
  const nav = useNavigate();
  const ready = data.readiness.find((r) => r.status === 'SUBMITTED');
  const nothing = !data.readiness.length && !data.enquiries.length && !data.transportDocuments.length && !data.freightInvoices.length;
  if (nothing && !data.forwarders.length) return null;
  return (
    <section className="card section-card">
      <div className="toolbar"><h3>Freight</h3>
        {canManage && data.forwarders.length > 0 && <button className="btn btn-secondary btn-sm" onClick={() => nav(`/staff/freight/new?po=${poId}`)}>Ask for freight rates</button>}</div>
      {ready && <p className="pad small"><strong>Goods ready {fmtDate(ready.readyDate)}</strong> (readiness notice {ready.number}) at {[ready.pickup?.name, ready.pickup?.city].filter(Boolean).join(', ')}{cargoText(ready) ? ` · ${cargoText(ready)}` : ''}{ready.contact?.name ? ` · contact ${ready.contact.name}` : ''}</p>}
      {nothing && <p className="pad muted small">Nothing yet. Ask a forwarder for rates once you know when the goods are ready — the supplier can tell you with a readiness notice.</p>}
      {data.enquiries.length > 0 && <table className="table static compact"><thead><tr><th>Enquiry</th><th>Forwarder</th><th>Route</th><th>Status</th></tr></thead>
        <tbody>{data.enquiries.map((e) => <tr key={e.id}><td><Link className="mono" to={`/staff/freight/${e.id}`}>{e.number}</Link></td><td>{e.forwarder}</td><td className="small">{e.origin} → {e.destination}{e.mode ? ` · ${MODE_LABEL[e.mode]}` : ''}</td>
          <td><Badge tone={ENQUIRY_STATUS[e.status]?.tone}>{ENQUIRY_STATUS[e.status]?.label ?? e.status}</Badge></td></tr>)}</tbody></table>}
      {data.transportDocuments.length > 0 && <TransportDocs docs={data.transportDocuments} />}
      {data.freightInvoices.length > 0 && <FreightInvoices rows={data.freightInvoices} />}
    </section>
  );
}

export function TransportDocs({ docs }: { docs: Doc[] }) {
  return (
    <table className="table static compact"><thead><tr><th>BL / AWB</th><th>Vessel / flight</th><th>Departs</th><th>Arrives</th><th /></tr></thead>
      <tbody>{docs.map((d) => <tr key={d.id}><td><span className="mono">{d.number}</span> <span className="muted small">{d.kind}{d.final === false ? ' · draft' : ''}</span>{d.carrier && <div className="muted small">{d.carrier}</div>}</td>
        <td className="small">{d.flightNo ?? [d.vessel, d.voyage].filter(Boolean).join(' / ')}</td><td className="small nowrap">{fmtDate(d.etd)}</td><td className="small nowrap">{fmtDate(d.eta)}</td>
        <td className="actions">{d.file && <a className="link-btn small" href={`/api/freight/files/transport/${d.id}`} target="_blank" rel="noreferrer">PDF</a>}</td></tr>)}</tbody></table>
  );
}

export function FreightInvoices({ rows }: { rows: Inv[] }) {
  return (
    <table className="table static compact"><thead><tr><th>Freight invoice</th><th>Date</th><th className="num">Total</th><th>In Invoices</th><th /></tr></thead>
      <tbody>{rows.map((i) => <tr key={i.id}><td className="mono">{i.number}</td><td className="small nowrap">{fmtDate(i.invoiceDate)}</td><td className="num nowrap">{i.currency} {Number(i.total).toLocaleString('en-IN', { minimumFractionDigits: 2 })}</td>
        <td className="small">{i.supplierInvoiceId ? <Link to={`/staff/ap/invoices/${i.supplierInvoiceId}`}>Draft for AP</Link> : <span className="muted">{i.notFiled ?? 'Not filed'}</span>}</td>
        <td className="actions">{i.file && <a className="link-btn small" href={`/api/freight/files/invoice/${i.id}`} target="_blank" rel="noreferrer">PDF</a>}</td></tr>)}</tbody></table>
  );
}

export { fmtDateTime };
