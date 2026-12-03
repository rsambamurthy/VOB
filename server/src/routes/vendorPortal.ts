import { Router } from 'express';
import { z } from 'zod';
import { and, asc, desc, eq } from 'drizzle-orm';
import { db, schema } from '../lib/db.js';

const { vendors, documents, approvalSteps } = schema;
import { ah, HttpError } from '../lib/http.js';
import { requireVendor, vendorCtx } from '../auth/session.js';
import { audit } from '../lib/audit.js';
import { getPublished } from '../services/config.js';
import type { Profile } from '../lib/profileEngine.js';
import { removeStored } from '../integrations/storage/index.js';
import { runKyc, latestChecks } from '../integrations/kyc/index.js';
import { checkDef, checkList, checkOffered, localeFor } from '../countries/registry.js';
import { hasFeature } from '../services/limits.js';
import { pendingOrderCount } from '../services/orders/queries.js';
import { scorecardFor } from '../services/scorecards.js';
import { extractionsFor, dataEntryMode } from '../integrations/ai/index.js';
import { exportVendorData, needsConsent, noticeFor, recordConsent, requestErasure } from '../services/privacy.js';
import { cancelChangeRequest, changeRequestsForVendor, flagsFor, openChangeRequest, submitChangeRequest } from '../services/lifecycle.js';
import { arLabel, localizeConfig, supplierLanguages, translateMessage, vendorLanguage, type Lang } from '../i18n/index.js';
import { addDocument, applyExtractedValues, formState, isEditableStatus, saveSection, submitForReview, type Actor } from '../services/onboarding.js';
import { upload } from '../lib/upload.js';
import { acceptAgreement } from '../services/agreements.js';
import { answerRoutes } from './questionnaires.js';
import { guideRoutes } from './guide.js';
import { supplierActionRoutes } from './correctiveActions.js';
import { supplierSourcingRoutes } from './supplierSourcing.js';
import { supplierContractRoutes } from './contractReview.js';
import { contractsOn } from '../services/contracts/config.js';
import { vendorContracts } from '../services/contracts/negotiation.js';
import { invitationCount } from '../services/sourcing/bidders.js';
import { sourcingOn } from '../services/sourcing/config.js';
import { actionsFor } from '../services/correctiveActions.js';

export const vendorRouter = Router();
vendorRouter.use(requireVendor);

/** DPDP: nothing is collected until the vendor has accepted the current privacy notice. */
const requireConsent = ah(async (req, _res, next) => {
  const { vendorId, tenant } = vendorCtx(req);
  const v = await db.query.vendors.findFirst({ where: eq(vendors.id, vendorId), columns: { consentVersion: true } });
  if (!v || needsConsent(tenant, v)) throw new HttpError(403, 'Please read and accept the privacy notice first', undefined, 'CONSENT_REQUIRED');
  next();
});
for (const path of ['/profile/:section', '/documents', '/verify/:kind', '/extractions/:id/apply', '/submit', '/change-requests', '/confirm-details', '/agreements', '/questionnaires', '/actions', '/events', '/bidder-registration']) vendorRouter.use(path, (req, res, next) => (req.method === 'GET' ? next() : requireConsent(req, res, next)));

/** The supplier, as the one acting (their contact email is what the history shows). */
const supplier = (req: { ip?: string }, v: { contactEmail: string }): Actor => ({ name: v.contactEmail, ip: req.ip });

async function loadMine(req: Parameters<typeof vendorCtx>[0]) {
  const { vendorId, tenant } = vendorCtx(req);
  const v = await db.query.vendors.findFirst({
    where: and(eq(vendors.tenantId, tenant.id), eq(vendors.id, vendorId)),
    with: { documents: { orderBy: desc(documents.uploadedAt) }, steps: { orderBy: [desc(approvalSteps.cycle), asc(approvalSteps.level)] } },
  });
  if (!v) throw new HttpError(404, 'Vendor not found');
  return v;
}

/** What the vendor may see about a check — no raw provider payload. */
export function publicCheck(c: { id: string; kind: string; status: string; message: string; inputMasked: string; nameOnRecord: string | null; nameMatch: number | null; test: boolean; createdAt: Date; data: Record<string, string> | null }) {
  return { id: c.id, kind: c.kind, status: c.status, message: c.message, inputMasked: c.inputMasked, nameOnRecord: c.nameOnRecord, nameMatch: c.nameMatch, test: c.test, checkedAt: c.createdAt, data: c.data };
}

function assertEditable(status: string) {
  if (!isEditableStatus(status)) throw new HttpError(409, 'Your registration has been submitted and can no longer be edited');
}

const arLabelFor = (s: string, lang: Lang) => (lang === 'ar' ? arLabel(s) : s);

/** The supplier's portal and email language (from the languages the buyer offers). */
vendorRouter.put('/language', ah(async (req, res) => {
  const v = await loadMine(req);
  const { language } = z.object({ language: z.enum(['en', 'ar']) }).parse(req.body);
  if (!supplierLanguages(vendorCtx(req).tenant).includes(language)) throw new HttpError(400, 'This language isn’t offered');
  await db.update(vendors).set({ language }).where(eq(vendors.id, v.id));
  res.json({ language });
}));

vendorRouter.get('/', ah(async (req, res) => {
  const v = await loadMine(req);
  const profile = v.profile as Profile;
  const lang = vendorLanguage(vendorCtx(req).tenant, v);
  const lastSendBack = v.steps.find((s) => s.status === 'SENT_BACK' && s.cycle === v.reviewCycle);
  const { inviteToken: _t, ...rest } = v;
  // Superseded / rejected files are kept for audit but not shown to the vendor.
  const vendor = { ...rest, documents: rest.documents.filter((d) => d.status === 'ACTIVE' || (d.status === 'PENDING' && (!d.uploadedById || d.changeRequestId))).map(({ storagePath: _p, ...d }) => d) };
  const tenant = vendorCtx(req).tenant;
  const { config: stored } = await getPublished(tenant.id);
  // What the supplier reads is in their language; values and rules are the same.
  const config = localizeConfig(stored, lang);
  const tx = (s: string) => translateMessage(s, lang);
  const form = await formState(tenant, stored, v, { profile, lang });
  res.json({
    language: lang,
    // Reviewers' identities and remarks are internal; the vendor only sees level, label and status (plus send-back remarks).
    vendor: { ...vendor, steps: v.steps.filter((s) => s.cycle === v.reviewCycle).map((s) => ({ id: s.id, cycle: s.cycle, level: s.level, label: arLabelFor(s.label, lang), status: s.status, actedAt: s.actedAt })) },
    sendBackRemarks: v.status === 'SENT_BACK' ? lastSendBack?.remarks : undefined,
    correctiveActions: await actionsFor(v.id, { forSupplier: true }),
    config: { sections: config.sections, guide: config.guide, levels: config.workflow.levels.map((l) => l.label) },
    // Fields, documents and agreements still to do; documents first offers "if it applies" documents.
    checklist: form.checklist,
    docRequirements: form.docRequirements,
    agreements: form.agreements,
    questionnaires: form.questionnaires,
    editable: isEditableStatus(v.status),
    lifecycle: v.status === 'APPROVED' ? {
      blocked: !!v.blockedAt,
      // Held because a required document lapsed: the supplier can upload the renewal; the reason is shown.
      hold: v.blockedAt && v.blockSource === 'EXPIRY' ? { reason: v.blockedReason && lang === 'ar' ? v.blockedReason.replace(/^Expired: /, '').split('; ').map((d) => arLabelFor(d, lang)).join('؛ ') : v.blockedReason } : null,
      // Internal review outcomes stay internal; the vendor sees hold, expiry and pending-change flags.
      flags: flagsFor(v, v.documents, !!(await openChangeRequest(v.id))).filter((f) => !f.code.startsWith('REVIEW_') && f.code !== 'EMAIL_BOUNCING').map((f) => ({ ...f, label: tx(f.label) })),
      lastConfirmedAt: v.lastConfirmedAt, nextReviewAt: v.nextReviewAt,
      changeRequests: (await changeRequestsForVendor(v.id)).slice(0, 5).map((cr) => ({ id: cr.id, status: cr.status, byBuyer: !!cr.raisedById, changes: cr.changes, documentIds: cr.documentIds, note: cr.note, remarks: cr.status === 'REJECTED' && !cr.raisedById ? cr.remarks : null, createdAt: cr.createdAt, decidedAt: cr.decidedAt, steps: cr.steps.map((s) => ({ id: s.id, level: s.level, label: arLabelFor(s.label, lang), status: s.status })) })),
    } : null,
    buyer: { name: tenant.name, branding: tenant.branding, workspace: tenant.slug, ...localeFor(tenant.country), languages: supplierLanguages(tenant) },
    // Internal compliance checks (sanctions screening) are run by the buyer, never shown to the supplier.
    verifiable: checkList(tenant.country).filter((c) => c.scope !== 'home').map((c) => (lang === 'en' ? c : { ...c, label: tx(c.label), buttonLabel: tx(c.buttonLabel), resultLabels: c.resultLabels && { ok: tx(c.resultLabels.ok), fail: tx(c.resultLabels.fail) } })),
    orders: hasFeature(tenant, 'collab') ? { enabled: true, pending: await pendingOrderCount(v.id) } : { enabled: false, pending: 0 },
    signedInAs: vendorCtx(req).contactEmail ?? v.contactEmail,
    privacy: { ...noticeFor(tenant, lang), needsConsent: needsConsent(tenant, v), consentAt: v.consentAt, consentVersion: v.consentVersion, erasureRequestedAt: v.erasureRequestedAt },
    checks: (await latestChecks(v.id)).filter((c) => checkDef(c.kind)?.def.scope !== 'home').map((c) => { const p = publicCheck(c); return { ...p, message: tx(p.message) }; }),
    extractions: await extractionsFor(v.id, profile, config),
    // 'automatic': the portal starts with the documents and fills the form from them.
    dataEntry: dataEntryMode(tenant),
    // The buyer shares the supplier's performance scorecard with them.
    scorecard: !!tenant.settings.scorecard?.showToSuppliers && v.status === 'APPROVED',
    // Sourcing: the portal shows My events; outside bidders go there instead of the onboarding form.
    contracts: contractsOn(tenant) ? (await vendorContracts(tenant, v.id)).length : 0,
    sourcing: sourcingOn(tenant) ? { invitations: await invitationCount(v.id), bidderOnly: v.bidderOnly, registered: !v.bidderOnly || !!v.bidderRegisteredAt } : null,
  });
}));

/** The supplier's own performance scorecard, when the buyer shares it (no buyer names or comments). */
vendorRouter.get('/scorecard', ah(async (req, res) => {
  const v = await loadMine(req);
  const tenant = vendorCtx(req).tenant;
  if (!tenant.settings.scorecard?.showToSuppliers || v.status !== 'APPROVED') throw new HttpError(404, 'Not available');
  const days = [30, 90, 180, 365].includes(Number(req.query.days)) ? Number(req.query.days) : 90;
  const { ratings, ...card } = await scorecardFor(tenant, v.id, days);
  res.json({ ...card, ratingsCount: ratings.length, late: card.late.map(({ poId: _p, ...l }) => l) });
}));

vendorRouter.put('/profile/:section', ah(async (req, res) => {
  const v = await loadMine(req);
  assertEditable(v.status);
  const { config } = await getPublished(v.tenantId);
  const profile = await saveSection(config, v, req.params.section, z.record(z.string(), z.unknown()).parse(req.body), supplier(req, v));
  res.json(await formState(vendorCtx(req).tenant, config, v, { profile, lang: vendorLanguage(vendorCtx(req).tenant, v) }));
}));

vendorRouter.post('/documents', upload.single('file'), ah(async (req, res) => {
  const v = await loadMine(req);
  if (!req.file) throw new HttpError(400, 'No file uploaded');
  const approved = v.status === 'APPROVED';
  if (!approved) assertEditable(v.status);
  if (approved && await openChangeRequest(v.id)) throw new HttpError(409, 'Wait for your open change request to be decided (or cancel it) before uploading more documents.');
  const { config } = await getPublished(v.tenantId);
  // Approved vendors' uploads wait in a change request; during onboarding they count straight away.
  const doc = await addDocument(vendorCtx(req).tenant, config, v, req.file, String(req.body.docType ?? ''), req.body.expiresOn, supplier(req, v), { pending: approved });
  const { storagePath: _p, ...safe } = doc;
  res.status(201).json(safe);
}));

vendorRouter.delete('/documents/:docId', ah(async (req, res) => {
  const v = await loadMine(req);
  const doc = v.documents.find((d) => d.id === req.params.docId);
  if (!doc) throw new HttpError(404, 'Document not found');
  // Approved vendors may only remove new uploads that aren't part of a submitted change request.
  if (v.status === 'APPROVED') { if (doc.status !== 'PENDING' || doc.changeRequestId || doc.uploadedById) throw new HttpError(409, 'This document is in use. Upload a replacement and submit a change request instead.'); }
  else assertEditable(v.status);
  await db.delete(documents).where(eq(documents.id, doc.id));
  await removeStored(doc);
  await audit({ tenantId: v.tenantId, vendorId: v.id, actor: v.contactEmail, action: 'DOCUMENT_REMOVED', detail: { docType: doc.docType, fileName: doc.fileName }, ip: req.ip });
  res.json({ ok: true });
}));

vendorRouter.post('/verify/:kind', ah(async (req, res) => {
  const v = await loadMine(req);
  const kind = z.string().max(40).parse(req.params.kind);
  const found = checkDef(kind);
  if (!found || found.def.scope === 'home' || !checkOffered(found.def, vendorCtx(req).tenant.country)) throw new HttpError(404, 'Unknown check');
  const result = await runKyc(v, kind, z.record(z.string(), z.string().max(40)).parse(req.body), v.contactEmail);
  await audit({ tenantId: v.tenantId, vendorId: v.id, actor: v.contactEmail, action: 'VERIFICATION_RUN', detail: { kind, status: result.status, cached: 'cached' in result }, ip: req.ip });
  const shown = publicCheck(result);
  res.json({ ...shown, message: translateMessage(shown.message, vendorLanguage(vendorCtx(req).tenant, v)) });
}));

/** Copy AI-read values into the form (only the fields the vendor picked, only fields this workspace has). */
vendorRouter.post('/extractions/:id/apply', ah(async (req, res) => {
  const v = await loadMine(req);
  assertEditable(v.status);
  const { fieldIds } = z.object({ fieldIds: z.array(z.string()).min(1).max(30) }).parse(req.body);
  const { config } = await getPublished(v.tenantId);
  const { applied, profile } = await applyExtractedValues(config, v, req.params.id, fieldIds, supplier(req, v));
  const { checklist } = await formState(vendorCtx(req).tenant, config, v, { profile, lang: vendorLanguage(vendorCtx(req).tenant, v) });
  res.json({ applied, checklist, profile });
}));

/** Accept an agreement: the version shown (versionId), with the signer's name and designation. Also for approved suppliers asked to accept a new version. */
vendorRouter.post('/agreements/:id/accept', ah(async (req, res) => {
  const v = await loadMine(req);
  if (!isEditableStatus(v.status) && v.status !== 'APPROVED') throw new HttpError(409, 'Your registration has been submitted and can no longer be edited');
  const body = z.object({
    versionId: z.string().min(1),
    signerName: z.string().trim().min(3, 'Type your full name').max(120),
    signerDesignation: z.string().trim().min(2, 'Type your designation').max(120),
    agree: z.literal(true, { error: 'Tick “I agree” to accept' }),
  }).parse(req.body);
  const lang = vendorLanguage(vendorCtx(req).tenant, v);
  await acceptAgreement(v, req.params.id, body.versionId, body, { email: vendorCtx(req).contactEmail ?? v.contactEmail, ip: req.ip, userAgent: req.get('user-agent'), language: lang });
  const { config } = await getPublished(v.tenantId);
  const form = await formState(vendorCtx(req).tenant, config, v, { lang });
  res.json({ checklist: form.checklist, agreements: form.agreements });
}));

// Questionnaires: the same answering routes as a buyer filling in for the supplier.
// Corrective actions the buyer asked for (answered also after approval).
supplierActionRoutes(vendorRouter, { vendor: loadMine, tenant: (req) => vendorCtx(req).tenant, actor: (req, v) => supplier(req, v) });
// Contracts shared with the supplier: the same review routes as the email-link portal.
supplierContractRoutes(vendorRouter, (req) => vendorCtx(req));
supplierSourcingRoutes(vendorRouter, { vendor: loadMine, tenant: (req) => vendorCtx(req).tenant, actor: (req, v) => supplier(req, v), lang: (req, v) => vendorLanguage(vendorCtx(req).tenant, v) });

// The supplier guide: next step, check before submitting, send-back to-do, questions.
guideRoutes(vendorRouter, {
  vendor: loadMine,
  tenant: (req) => vendorCtx(req).tenant,
  lang: (req, v) => vendorLanguage(vendorCtx(req).tenant, v),
  who: (_req, v) => v.contactEmail,
});

answerRoutes(vendorRouter, {
  vendor: loadMine,
  actor: (req, v) => supplier(req, v),
  respond: async (req, v) => {
    const { config } = await getPublished(v.tenantId);
    const fresh = await loadMine(req);
    const { checklist, questionnaires } = await formState(vendorCtx(req).tenant, config, fresh, { lang: vendorLanguage(vendorCtx(req).tenant, fresh) });
    return { checklist, questionnaires };
  },
});

vendorRouter.post('/submit', ah(async (req, res) => {
  const v = await loadMine(req);
  assertEditable(v.status);
  const { config } = await getPublished(v.tenantId);
  await submitForReview(vendorCtx(req).tenant, config, v, supplier(req, v), vendorLanguage(vendorCtx(req).tenant, v));
  res.json({ ok: true });
}));

/* ---------- After approval ---------- */

vendorRouter.post('/change-requests', ah(async (req, res) => {
  const v = await loadMine(req);
  const input = z.object({ changes: z.record(z.string(), z.record(z.string(), z.unknown())).default({}), note: z.string().max(1000).optional() }).parse(req.body);
  const cr = await submitChangeRequest(v, input, req.ip);
  res.status(201).json({ id: cr.id });
}));

vendorRouter.post('/change-requests/:id/cancel', ah(async (req, res) => {
  const v = await loadMine(req);
  await cancelChangeRequest(v, req.params.id, req.ip);
  res.json({ ok: true });
}));

/** Periodic review: the vendor confirms their registered details are still correct. */
vendorRouter.post('/confirm-details', ah(async (req, res) => {
  const v = await loadMine(req);
  if (v.status !== 'APPROVED') throw new HttpError(409, 'Only approved vendors confirm their details');
  await db.update(vendors).set({ lastConfirmedAt: new Date() }).where(eq(vendors.id, v.id));
  await audit({ tenantId: v.tenantId, vendorId: v.id, actor: v.contactEmail, action: 'DETAILS_CONFIRMED', ip: req.ip });
  res.json({ ok: true });
}));

/* ---------- Privacy (DPDP) ---------- */

vendorRouter.post('/consent', ah(async (req, res) => {
  const v = await loadMine(req);
  const { version } = z.object({ version: z.number().int() }).parse(req.body);
  await recordConsent(vendorCtx(req).tenant, v, version, req.ip);
  res.json({ ok: true });
}));

/** Access request: everything we hold about the vendor, as a JSON download. */
vendorRouter.get('/my-data', ah(async (req, res) => {
  const v = await loadMine(req);
  await audit({ tenantId: v.tenantId, vendorId: v.id, actor: v.contactEmail, action: 'DATA_EXPORTED', detail: { by: 'vendor' }, ip: req.ip });
  res.setHeader('Content-Disposition', `attachment; filename="${v.code}-my-data.json"`);
  res.json(await exportVendorData(v, { forStaff: false }));
}));

/** Withdraw consent and ask for deletion; an administrator acts on it. */
vendorRouter.post('/erasure-request', ah(async (req, res) => {
  const v = await loadMine(req);
  const { reason } = z.object({ reason: z.string().max(500).default('') }).parse(req.body);
  await requestErasure(v, reason, req.ip);
  res.json({ ok: true });
}));
