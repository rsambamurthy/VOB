import { WebhooksCard } from '../../components/Webhooks';
import { ForwardersCard } from '../../components/Forwarders';
import { useEffect, useState, type ReactNode } from 'react';
import { api } from '../../lib/api';
import { useSession } from '../../lib/session';
import { Alert } from '../../components/ui';
import { fmtDateTime } from '../../lib/format';

interface Status {
  email: { provider: string; live: boolean; from: string; counts: Record<string, number>; lastFailures: { to: string; subject: string; error: string; createdAt: string }[] };
  sms: { provider: string; live: boolean; counts: Record<string, number> };
  storage: { driver: string; scan: string; bucket?: string };
  kyc: { provider: string; live: boolean; packs: { code: string; country: string; title: string; provider: string; live: boolean; partlyLive?: boolean; home: boolean; checks?: { kind: string; label: string; provider: string; live: boolean }[] }[] };
  ai: { helpAnswers?: boolean; helpLive?: boolean; ask?: boolean; askLive?: boolean; preReview?: boolean; preReviewLive?: boolean; preReviewPrecision?: 'ranges' | 'exact'; guide?: boolean; guideLive?: boolean; provider: string; live: boolean; model?: string; supports: string[]; enabledForWorkspace: boolean; dataEntry?: 'manual' | 'assisted' | 'automatic'; aiPlan?: boolean };
  jobs: { running: boolean };
  devMode: boolean;
}

const PROVIDER_NAMES: Record<string, string> = { test: 'Test mode', smtp: 'SMTP', sendgrid: 'SendGrid', resend: 'Resend', msg91: 'MSG91', twilio: 'Twilio', local: 'Server disk', s3: 'S3-compatible', azure: 'Azure Blob', mock: 'Test mode', surepass: 'Surepass', anthropic: 'Claude (Anthropic)' };

function Card({ title, live, provider, children, env }: { title: string; live: boolean; provider: string; children: ReactNode; env: string }) {
  return (
    <section className="card pad int-card">
      <div className="row-between"><h3>{title}</h3><span className={`badge ${live ? 'badge-approved' : 'badge-under_review'}`}>{live ? 'Live' : 'Test mode'}</span></div>
      <p className="small"><strong>{PROVIDER_NAMES[provider] ?? provider}</strong></p>
      {children}
      {!live && <details className="small muted env-hint"><summary>How to go live</summary><pre className="code light">{env}</pre><p>Set these on the server (in <code>server/.env</code> locally, or your host’s environment variables) and restart.</p></details>}
    </section>
  );
}

export function Integrations() {
  const { me, refresh } = useSession();
  const [s, setS] = useState<Status>();
  const [msg, setMsg] = useState<{ kind: 'success' | 'error' | 'info'; text: string }>();
  const [phone, setPhone] = useState('');
  const load = () => api<Status>('/admin/integrations').then(setS).catch((e) => setMsg({ kind: 'error', text: e.message }));
  useEffect(() => { load(); }, []);
  if (!s || !me) return <div className="page"><div className="spinner" /></div>;
  const otp = me.tenant.settings.vendorOtpChannel ?? 'email';
  const onb = me.plan?.features.onboarding !== false;

  async function run(path: string, body: unknown, ok: (r: any) => string) {
    setMsg(undefined);
    try { const r = await api(path, { body }); setMsg({ kind: 'success', text: ok(r) }); load(); } catch (e: any) { setMsg({ kind: 'error', text: e.message }); }
  }
  async function setting(patch: Record<string, unknown>, text: string) {
    try { await api('/admin/tenant', { method: 'PATCH', body: { settings: patch } }); await refresh(); await load(); setMsg({ kind: 'success', text }); } catch (e: any) { setMsg({ kind: 'error', text: e.message }); }
  }
  const counts = (c: Record<string, number>) => ['SENT', 'QUEUED', 'FAILED', 'TEST'].filter((k) => c[k]).map((k) => `${c[k]} ${k.toLowerCase()}`).join(' · ') || 'nothing yet';

  return (
    <div className="page">
      <header className="page-head"><div><h1>Integrations</h1><p className="muted">{onb ? 'Email, SMS, file storage, verification and AI.' : 'Email, file storage and AI.'} Providers are set up on the server; everything runs safely in <strong>test mode</strong> until keys are added.</p></div></header>
      {msg && <Alert kind={msg.kind}>{msg.text}</Alert>}
      {!s.jobs.running && !s.devMode && <Alert kind="warning">The background job queue isn’t running — emails and document reading are processed in-line. Check server logs.</Alert>}
      <div className="int-grid">
        <Card title="Email" live={s.email.live} provider={s.email.provider} env={'EMAIL_PROVIDER=resend          # or sendgrid / smtp\nEMAIL_FROM="Acme Supplier Portal <no-reply@yourdomain.com>"\nRESEND_API_KEY=re_...\n# or: SENDGRID_API_KEY=SG....\n# or SMTP (not on Railway Free/Hobby): SMTP_HOST, SMTP_USER, SMTP_PASS'}>
          <p className="small muted">From: {s.email.from}<br />This workspace: {counts(s.email.counts)}</p>
          {s.email.lastFailures.length > 0 && <ul className="plain-list small">{s.email.lastFailures.map((f, i) => <li key={i}><span className="diff-text">Failed</span> {f.subject} → {f.to}<span className="muted block">{f.error} · {fmtDateTime(f.createdAt)}</span></li>)}</ul>}
          <button className="btn btn-secondary btn-sm" onClick={() => run('/admin/integrations/test-email', {}, (r) => s.email.live ? `Test email sent to ${r.to}.` : `Test email recorded for ${r.to} — see Mailbox (test mode).`)}>Send me a test email</button>
        </Card>

        {onb && <Card title="SMS" live={s.sms.live} provider={s.sms.provider} env={'SMS_PROVIDER=msg91            # India (DLT)\nMSG91_AUTH_KEY=...\nMSG91_OTP_TEMPLATE_ID=...      # DLT-approved OTP template\n# or for international numbers:\n# SMS_PROVIDER=twilio\n# TWILIO_ACCOUNT_SID=AC...  TWILIO_AUTH_TOKEN=...  TWILIO_FROM=+1...'}>
          <p className="small muted">This workspace: {counts(s.sms.counts)}</p>
          <div className="field"><label htmlFor="otp-ch">Send vendor sign-in codes by</label>
            <select id="otp-ch" value={otp} onChange={(e) => setting({ vendorOtpChannel: e.target.value }, 'Sign-in code delivery updated.')}>
              <option value="email">Email only</option><option value="sms">SMS (email if SMS fails)</option><option value="both">Email and SMS</option>
            </select></div>
          <div className="inline-form">
            <input placeholder="Mobile number" value={phone} onChange={(e) => setPhone(e.target.value)} aria-label="Mobile number for test" />
            <button className="btn btn-secondary btn-sm" disabled={phone.length < 8} onClick={() => run('/admin/integrations/test-sms', { to: phone }, () => (s.sms.live ? 'Test SMS sent.' : 'Test SMS recorded (test mode — nothing was sent).'))}>Send test SMS</button>
          </div>
        </Card>}

        <Card title="Document storage" live={s.storage.driver !== 'local'} provider={s.storage.driver} env={'STORAGE_DRIVER=s3              # AWS S3, Cloudflare R2, MinIO…\nS3_BUCKET=vendor-docs\nS3_REGION=ap-south-1\nS3_ACCESS_KEY_ID=...\nS3_SECRET_ACCESS_KEY=...\n# S3_ENDPOINT=https://<account>.r2.cloudflarestorage.com\n# or: STORAGE_DRIVER=azure + AZURE_STORAGE_CONNECTION_STRING=...\n\nSCAN_PROVIDER=clamav           # virus scanning via clamd\nCLAMAV_HOST=127.0.0.1'}>
          <p className="small muted">{s.storage.bucket ? `Bucket / container: ${s.storage.bucket}` : 'Files are stored on the server’s disk (fine for a single server; use cloud storage in production).'}<br />
            Virus scanning: {s.storage.scan === 'clamav' ? 'ClamAV' : 'off'} · File contents are always checked to be real PDF / PNG / JPG, and PDFs with scripts are refused.</p>
          <button className="btn btn-secondary btn-sm" onClick={() => run('/admin/integrations/test-storage', {}, (r) => `Storage OK — ${r.detail}.`)}>Check storage</button>
        </Card>

        {onb && s.kyc.packs.map((p) => (
          <Card key={p.code} title={`${p.title} (${p.country})`} live={p.live} provider={p.provider} env={CHECK_ENV[p.code] ?? AGGREGATOR_ENV}>
            <p className="small muted">{p.home ? 'Used for your suppliers.' : `Used for suppliers from ${p.country}.`} Vendors run checks from the form; reviewers can re-run them from the vendor page. Identical checks are reused for 24 hours and limited per vendor per day to control provider fees. Only masked identifiers are stored.</p>
            {p.checks && p.checks.length > 1 && (
              <ul className="small check-modes">{p.checks.map((c) => <li key={c.kind}>{c.label}: {c.live ? <strong>live ({c.provider})</strong> : <span className="muted">test mode</span>}</li>)}</ul>
            )}
            {!p.live && CHECK_TEST[p.code] && <p className="small">Test mode answers instantly. {CHECK_TEST[p.code]}</p>}
          </Card>
        ))}

        <Card title={onb ? 'AI: document reading, help answers and Ask' : 'AI: contract reading and help answers'} live={s.ai.live} provider={s.ai.provider} env={'AI_PROVIDER=anthropic\nANTHROPIC_API_KEY=sk-ant-...\nAI_MODEL=claude-sonnet-5-5      # or claude-haiku-5-5 for lower cost'}>
          {!onb && <p className="small muted">Used to read uploaded contracts and write the contract watch summary — both are switched on under Administration → Contracts, and identifying details are masked before anything is sent.{s.ai.model && <> Model: <code>{s.ai.model}</code>.</>}</p>}
          {onb && <>
          <p className="small muted">Reads registration, tax and bank documents (India: GST, PAN, cheque, incorporation, Udyam; Saudi Arabia: CR, VAT certificate; UAE: trade licence, TRN certificate; Bahrain: CR, VAT certificate; Qatar: CR, tax card; Kuwait: commercial licence; Oman: CR, VAT certificate; Gulf bank letters), suggests values for the form, and shows reviewers where documents and form answers differ.{s.ai.model && <> Model: <code>{s.ai.model}</code>.</>}</p>
          <fieldset className="entry-modes">
            <legend>How suppliers enter their details</legend>
            {ENTRY_MODES.map((m) => {
              const mode = s.ai.dataEntry ?? (s.ai.enabledForWorkspace ? 'assisted' : 'manual');
              const locked = m.key !== 'manual' && s.ai.aiPlan === false;
              return (
                <label key={m.key} className={`check-item entry-mode ${mode === m.key ? 'on' : ''} ${locked ? 'locked' : ''}`}>
                  <input type="radio" name="dataEntry" disabled={locked} checked={mode === m.key} onChange={() => {
                    setS({ ...s, ai: { ...s.ai, dataEntry: m.key, enabledForWorkspace: m.key !== 'manual' } });
                    setting(m.key === 'manual' ? { aiExtraction: false } : { aiExtraction: true, dataEntry: m.key }, m.saved);
                  }} />
                  <span><strong>{m.title}</strong>{m.key === 'automatic' && <span className="vbadge v-test entry-new">AI</span>}<span className="muted small block">{m.text}{locked && ' Not included in your plan.'}</span></span>
                </label>
              );
            })}
            <p className="muted small">Assisted and Automatic send uploaded documents to the AI provider for reading; they are not used to train models. Check this fits your data-protection obligations.{!s.ai.live && ' (In test mode no document leaves the server, and values are only echoed back from what was typed.)'}</p>
          </fieldset>
          </>}
          <label className="check-item" style={{ marginTop: 10 }}><input type="checkbox" checked={s.ai.helpAnswers !== false} onChange={(e) => { const on = e.target.checked; setS({ ...s, ai: { ...s.ai, helpAnswers: on } }); setting({ helpAi: on }, on ? 'AI help answers turned on.' : 'AI help answers turned off.'); }} />
            <span><strong>Answer F1 help questions with AI</strong><span className="muted small block">{onb ? 'Staff and suppliers' : 'Staff'} can ask a question in their own words; the answer comes only from the help topics they can see. Only the question and those topics are sent to the AI provider.{!s.ai.helpLive && ' (In test mode the closest topic is shown instead.)'}</span></span></label>
          {onb && <>
          <label className="check-item" style={{ marginTop: 10 }}><input type="checkbox" checked={s.ai.ask !== false} onChange={(e) => { const on = e.target.checked; setS({ ...s, ai: { ...s.ai, ask: on } }); setting({ askAi: on }, on ? 'Ask turned on.' : 'Ask turned off.'); }} />
            <span><strong>Let staff ask about suppliers in their own words</strong><span className="muted small block">“Ask” in the top bar turns a question into one of VendorGate’s built-in searches and shows the matching records. Only the question is sent to the AI provider — never supplier data — and everyone sees only what their role allows.{!s.ai.askLive && ' (In test mode questions are matched by keywords instead.)'}</span></span></label>
          <label className="check-item" style={{ marginTop: 10 }}><input type="checkbox" checked={!!s.ai.preReview} onChange={(e) => { const on = e.target.checked; setS({ ...s, ai: { ...s.ai, preReview: on } }); setting({ aiPreReview: on }, on ? 'AI pre-review summaries turned on.' : 'AI pre-review summaries turned off.'); }} />
            <span><strong>Write an AI summary for approvers</strong><span className="muted small block">When a supplier is submitted, approvers see what VendorGate found (missing items, failed checks, documents that disagree with the form, duplicates, risk). With this on, the AI also writes a short summary, a recommendation and questions for the supplier. Privacy mode: the AI gets only general facts — choices from fixed lists, amounts, yes/no comparisons VendorGate works out itself (e.g. GSTIN state vs address), how the supplier compares with your approved suppliers, check results, risk bands — with the supplier called [SUPPLIER]. No names, registration or bank numbers, addresses, emails or free text are sent; VendorGate checks this before sending and refuses otherwise. Approvers can see exactly what was sent.{!s.ai.preReviewLive && ' (In test mode the summary is written from the findings without AI.)'}</span></span></label>
          {s.ai.preReview && (
            <div className="field" style={{ marginInlineStart: 28, maxWidth: 520 }}><label htmlFor="ai-precision">Amounts sent to the AI (turnover, company age)</label>
              <select id="ai-precision" value={s.ai.preReviewPrecision ?? 'ranges'} onChange={(e) => { const v = e.target.value as 'ranges' | 'exact'; setS({ ...s, ai: { ...s.ai, preReviewPrecision: v } }); setting({ aiPrecision: v }, v === 'exact' ? 'Exact amounts will be sent to the AI (never with names).' : 'Amounts will be sent to the AI as ranges.'); }}>
                <option value="ranges">Ranges — “10–100 million INR”, “5–10 years”</option>
                <option value="exact">Exact — “42,500,000 INR”, “7 years”</option>
              </select>
              <div className="field-help">Ranges are the most private. Exact amounts let the AI compare more precisely with market norms; a number with no name, registration or bank number attached doesn’t identify the supplier.</div></div>
          )}
          <label className="check-item" style={{ marginTop: 10 }}><input type="checkbox" checked={s.ai.guide !== false} onChange={(e) => { const on = e.target.checked; setS({ ...s, ai: { ...s.ai, guide: on } }); setting({ aiGuide: on }, on ? 'Send-back to-do lists will be written with AI.' : 'Send-back to-do lists will be made without AI.'); }} />
            <span><strong>Turn send-back remarks into a to-do list for the supplier with AI</strong><span className="muted small block">Suppliers always get a guide: the next step, what approvers would ask about before they submit, and answers to their questions (from help topics, with <em>Answer F1 help questions with AI</em>). With this on, when you send a registration back the AI also turns your remarks into a clear to-do list in the supplier's language, each point linked to the right tab. Privacy mode: the supplier's names and numbers in your remarks are replaced by placeholders before sending.{!s.ai.guideLive && ' (In test mode the remarks are split into points without AI.)'}</span></span></label>
          </>}
        </Card>
      </div>
      {me.plan?.features.collab && <ForwardersCard />}
      {me.plan?.features.collab && <WebhooksCard />}
    </div>
  );
}

const ENTRY_MODES: { key: 'manual' | 'assisted' | 'automatic'; title: string; text: string; saved: string }[] = [
  { key: 'manual', title: 'Manual', text: 'Suppliers type every field and upload documents. No document is read by AI.', saved: 'Suppliers now enter their details by hand.' },
  { key: 'assisted', title: 'Assisted', text: 'Suppliers fill in the form; after each upload the AI suggests values and the supplier chooses which to use. Reviewers see where documents and answers differ.', saved: 'AI now suggests values from documents.' },
  { key: 'automatic', title: 'Automatic — documents first', text: 'Suppliers start by uploading their documents and the form is filled in from them. Only values read with high confidence go into empty fields; bank details and other sensitive values always wait for the supplier to confirm, and nothing the supplier typed is overwritten.', saved: 'Suppliers now start with their documents; the form is filled in from them.' },
];

const CHECK_ENV: Record<string, string> = {
  GCC: 'SANCTIONS_PROVIDER=opensanctions\nOPENSANCTIONS_API_KEY=...\nOPENSANCTIONS_DATASET=sanctions     # or default (adds PEPs, debarment)\nOPENSANCTIONS_THRESHOLD=0.8\n\n# IBAN / account-holder checks through an aggregator:\nKYC_AGGREGATOR_URL=https://kyc.example.com\nKYC_AGGREGATOR_KEY=...\nKYC_AGGREGATOR_KINDS=gcc_iban',
  SA: 'WATHQ_API_KEY=...                  # Saudi CR (Wathq)\nWATHQ_CR_BASE_URL=https://api.wathq.sa/v5/commercialregistration\n\n# VAT (ZATCA) through an aggregator:\nKYC_AGGREGATOR_URL=https://kyc.example.com\nKYC_AGGREGATOR_KEY=...\nKYC_AGGREGATOR_KINDS=sa_vat',
  IN: 'KYC_PROVIDER=surepass\nSUREPASS_TOKEN=...\nSUREPASS_BASE_URL=https://kyc-api.surepass.io/api/v1   # sandbox: https://sandbox.surepass.io/api/v1\n# endpoint paths can be overridden: SUREPASS_PATH_GSTIN, _PAN, _BANK, _CIN',
};
const AGGREGATOR_ENV = '# Through a KYC aggregator or your own middleware (any check):\nKYC_AGGREGATOR_URL=https://kyc.example.com\nKYC_AGGREGATOR_KEY=...\nKYC_AGGREGATOR_KINDS=*            # or e.g. qa_cr,qa_tin\n# or a registry connector per check: REGISTRY_CONNECTORS=[{...}]  (see docs/VERIFICATION.md)';
const CHECK_TEST: Record<string, string> = {
  IN: 'Numbers whose 9th (PAN) or 13th (GSTIN) character is 0, or bank accounts ending in 0, come back “not found”.',
  GCC: 'Supplier or owner names containing “sanctioned”, “embargo test” or “blocked trading” come back as a possible match; IBANs ending in 0 come back “not confirmed”.',
  SA: 'CR numbers ending in 0, and VAT numbers whose 13th digit is 9, come back “not found”.',
  AE: 'TRNs whose 11th digit is 9 come back “not found”.',
  BH: 'CR numbers ending in 0 (before the branch), and VAT numbers whose 10th digit is 9, come back “not found”.',
  QA: 'CR numbers and TINs ending in 0 come back “not found”.',
  KW: 'CR numbers ending in 0 come back “not found”.',
  OM: 'CR and VAT numbers ending in 0 come back “not found”.',
};
