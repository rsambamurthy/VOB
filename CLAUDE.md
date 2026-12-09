# VendorGate — working rules

## Integrata Standard (read first)

This product follows the **Integrata Standard** — `integrata-platform/STANDARD.md` and `GLOSSARY.md`
(https://github.com/rsambamurthy/integrata-platform). VendorGate is the reference implementation.

- Import the standard, never copy it: UI from `@integrata/ui`, server set-up from `@integrata/server-kit`,
  public API and webhooks from `@integrata/api-kit`. If a second product would need it, it goes into a kit first.
- Screen words and status codes come from GLOSSARY.md (Business Partners, Administration, Supplier, UPPER_SNAKE codes).
- No raw colours or product-level button / alert / modal / table CSS — use the kit and `--ig-*` tokens.
- TypeScript strict, zod on every input, pg-boss for jobs, pino logs, exceljs (never `xlsx`), versioned migrations.
- Public API at `/api/v1` with workspace API keys, OpenAPI, Idempotency-Key, signed `X-Integrata-*` webhooks.
- Staff MFA, CSRF guard, 404 for records the user cannot see, at most 20 problems in an error.

### Differences from the Integrata Standard
- VendorGate is the reference implementation; its code is where the kits are extracted from (rollout steps 2–4).
- Tables and code keep the word `vendor`; screens move to "Supplier" (GLOSSARY.md).
- ERP connector webhooks send `X-Integrata-*` and keep the `X-VendorGate-*` headers alongside until customers have moved.
- Server set-up comes from `@integrata/server-kit`: logger (`lib/logger.ts`), `HttpError` / `ah` (`lib/http.ts`), Excel
  helpers (`lib/excel.ts`), `toCsv` (`lib/erpMapper.ts`), LibreOffice (`integrations/office`), job queue (`jobs/queue.ts`),
  TOTP, security headers, `no-store`, CSRF guard, `/api/health`, the error handler (`app.ts`) and file storage
  (`integrations/storage`: drivers, upload checks, ClamAV, settings via `storageEnvShape` in `lib/env.ts`). Those VendorGate files
  only re-export or configure the kit — change behaviour in the kit, not here. The two-factor card, set-up step and
  recovery codes come from `@integrata/ui` (`TwoStepCard`, `TwoStepSetup`, `RecoveryCodes`).
- `@integrata/ui` is loaded first in `web/src/main.tsx`. The frame, NavIcon, Modal / Alert / Empty, Pager, TabStrip, buttons,
  alerts, tabs, badges and their CSS live in the kit — change them there, not here. VendorGate's own CSS keeps the old
  variable names (`--brand`, `--ink`, `--af-*`, `--btn`…) as aliases of the kit's `--ig-*` tokens; new CSS uses `--ig-*`.

## Reuse, never duplicate (standing rule from the product owner)

Anything built must be reusable. When the same behaviour is needed in two places, build it once and use it in both —
never copy it. Copies drift apart and end up as version mismatches (example: "Fill in for supplier" missed
documents-first because the supplier portal had its own copy of that logic).

- Before writing a helper, component or rule, search for an existing one and extend it instead.
- If code is about to be copied, move it into a shared module first, then use it from both places.
- Shared lists and rules (statuses, field rules, document rules) live in one module and are imported, not re-typed.

### Where the shared pieces live

**Onboarding form** (supplier portal *and* a buyer filling in for the supplier):
- Server rules: `server/src/services/onboarding.ts`
  - `saveSection`, `addDocument`, `applyExtractedValues`, `submitForReview`
  - `docRequirementsFor`, `formState`, `checkExpiry`
- Routes `routes/vendorPortal.ts` and `routes/assist.ts` only handle permissions and response shape.
- Statuses: `server/src/lib/onboardingStatus.ts` (`EDITABLE_STATUSES`, `isEditableStatus`, `activeTypes`).
  - On the web side: `isEditableStatus` in `web/src/lib/types.ts`.
- File uploads: `server/src/lib/upload.ts`.
- Documents-first on the web: `web/src/lib/documentsFirst.ts`
  - `formTabs`, `useRefreshWhileReading`, `fieldSources`, `docLabelFor`
- Read-values cards: `ExtractionList` / `ExtractionCard`.
- Form rendering: `DynamicSection`, `DocumentsPanel`, `Checklist`.

**Agreements** (code of conduct, NDA):
- Rules: `server/src/services/agreements.ts`.
- Checklist and submit go through `services/onboarding.ts` (`formState`).
- Screens: one `AgreementsPanel` (`web/src/components/Agreements.tsx`) for the portal, the buyer's fill-in and reviewers.

**Questionnaires** (ESG, information security…):
- Rules: `server/src/services/questionnaires.ts`.
- Answering routes come from one `answerRoutes()` (`routes/questionnaires.ts`), mounted in both the portal and the buyer's fill-in.
- Screens: one `QuestionnairesPanel` (`web/src/components/Questionnaires.tsx`).
- Conditions reuse `RulePicker` / `ConditionEditor` from `pages/admin/config/shared.tsx`.

**Risk** (scores, monitoring, bank-change risk):
- Rules: `server/src/services/risk.ts`.
- Checks marked `monitor: 'critical'` in the country packs are re-checked by monitoring.
- Automatic holds go through `applySystemHold` (lifecycle), shared with document-expiry holds.
- Badges and signals: `web/src/components/Risk.tsx`.

**Pre-review for approvers**:
- Findings: `server/src/services/preReview.ts`, built from `formState`, checks, extractions, duplicates and risk.
- AI part: `integrations/ai/preReviewer.ts` (mock and Claude, like the help answerer).
- **Privacy mode is the only way the AI is used:** `gather()` builds a payload of general facts only (fixed-list choices, ranges, check results, bands) with names as `[SUPPLIER]` / `[OTHER-n]`, every finding has a safe `aiText`, and `leaks()` refuses to send if any value from the record appears. Names are put back locally; the payload is stored in `pre_reviews.sent_to_ai` (“What the AI saw”). Never add names, numbers, addresses, emails or free text to that payload.
- Facts worked out locally for the AI: `server/src/services/aiFacts.ts` — yes/no `comparisons` (general + each country pack's `consistencyFacts`, e.g. India's GSTIN state / PIN code / PAN type in `countries/in/consistency.ts`), `comparisonConcerns` (the ones that become findings), `peerComparison` (percentiles among approved suppliers, 5+ only) and amounts by `aiPrecision` (ranges or exact). Add new market comparisons here, not in the AI prompt.

**Supplier guide** (AI-guided onboarding — portal *and* the buyer's fill-in):
- What an approver would pick up: `server/src/services/submissionIssues.ts` — shared by the pre-review and the guide (staff, supplier and AI wording for each issue).
- Guide rules: `server/src/services/guide.ts` (next step, check before submit, send-back to-do, ask); routes from one `guideRoutes()` (`routes/guide.ts`), mounted in both the portal and assist.
- AI: send-back to-do in `integrations/ai/guideWriter.ts` (AI or rules); questions reuse the help answerer (`answerHelpQuestion` in `routes/help.ts`).
- Privacy helpers for every AI use: `server/src/services/aiPrivacy.ts` (`identifiersOf`, `leaks`, `pseudonymise`, `reidentify`, `optionValues`).
- Screens: `GuidePanel` and `SubmitCheck` (`web/src/components/Guide.tsx`); help article picking is shared with F1 (`articlesForQuestion`).

**Corrective actions** (suggested from findings, conditions of approval, evidence, reminders):
- Rules: `server/src/services/correctiveActions.ts` (`suggestActions`, `raiseActions`, `submitResponse`, `reviewAction`, `runActionReminders` — job `actions.daily`).
- Routes: `routes/correctiveActions.ts` — staff `actionsRouter` and the supplier's `supplierActionRoutes()` (portal).
- Overdue actions feed the risk score (`signalsFor`) and holds go through `applySystemHold`; open actions are the guide's next step and a pre-review finding.
- Screens: one `ActionsPanel` for supplier and staff, `StaffActions` / `RaiseActionsModal` (`web/src/components/CorrectiveActions.tsx`); overview page `pages/CorrectiveActions.tsx`.

**On-premises** (`DEPLOYMENT_MODE=onprem`):
- Licence rules (pure, signed Ed25519 tokens, states valid → expiring → grace → read-only): `server/src/lib/licence.ts`; public keys `lib/licenceKeys.ts`; storing/loading/reminders `services/licence.ts` (job `licence.daily`); Administration → Licence (`routes/licence.ts`, `pages/admin/Licence.tsx`).
- Read-only for staff via `licenceGuard` (auth/session.ts); limits and features from the licence in `plans.effectiveLimits`. Platform console, sign-up and billing are off on-prem (app.ts).
- Administration commands built into the image: `server/src/cli.ts` (`node server/dist/cli.js …`). Licence issuing tool for Integratatech: `server/scripts/licence.ts`.
- Kit: `onprem/` (docker-compose.yml, .env.template, nginx with a supplier-only port, scripts, docs, build-kit.sh). Never add an outbound call that is required — every external service must be optional.

**Plan / licence features** (cloud plans, workspace overrides and on-prem licences):
- One list: `server/src/lib/features.ts` (`FEATURES`, `resolveFeatures`, `SOURCING_FORMATS`). `addOn` features (Sourcing) are off unless switched on explicitly.
- Used by `plans.effectiveLimits`, `licence.licenceLimits`, the platform console (`/api/platform/plans`), the licence tool and Administration → Licence. Never re-type feature names or plan defaults on the web side.
- Every permission belongs to a product in `PERMISSION_FEATURE` (`lib/permissions.ts`; vendors.*, config.manage, actions.manage, reports.view → onboarding; orders.*, invoices.manage → collab). Without the product it is hidden on the Roles screen (`visiblePermissions`), not granted by the session (`effectivePermissions`), shown on no role chip, and dropped when a role is created or edited (permissions a role already has are kept for a later upgrade).
- Default roles carry `feature`: `rolesFor(features)` decides which a new workspace gets, `roleHidden` hides the others, and `ensureDefaultRoles` adds missing ones when a plan gains a product (platform tenant PATCH) and at start-up.
- Administration follows the plan: a Contracts-only workspace shows only Users, Roles, Contracts, Workspace, Sign-in, Integrations, Help topics, Billing/Licence and Audit. Workspace hides supplier language, re-verification and the supplier privacy notice (working days stay: contract approvals use them); Integrations hides SMS, verification checks and supplier AI options; ERP integration is onboarding-only (`ONBOARDING_PATHS` answers 404, option `requires: ['erp', 'onboarding']`). A new admin screen or setting must say which product it serves.

**Sourcing** (RFQs and e-auctions):
- Configuration — the only place that decides what is on: `server/src/services/sourcing/config.ts`. Layers: plan/licence (`sourcing` add-on + `sourcingFormats`) → workspace switch → formats → sub-features (`SUB_FEATURES`, some `requires` a plan feature) → rule defaults and locks (`RULES`) → per event (`resolveRules`). Use `sourcingOn` / `formatOn` / `featureOn` / `resolveRules` / `assertSourcingOn`; never read `settings.sourcing` by hand.
- New formats and options are added to the catalogue with `available: false` and flipped when released.
- Events store a snapshot of their rules and options when published; settings changes never alter a published event.
- Tables: `sourcing_events`, `sourcing_lots`, `sourcing_lines`, `sourcing_bidders` (always a VendorGate supplier), `sourcing_submissions` (sealed, encrypted), `sourcing_bids` (append-only, hash-chained), `sourcing_awards`.
- Events: `services/sourcing/events.ts` — numbering per format and year (`NUMBER_PREFIX`), drafts, lots/lines (`saveItems`, Excel `itemsTemplate` / `readItems`), templates (`copyEvent`), checks (`eventIssues`), `submitEvent` / `withdrawEvent` / `cancelEvent`. Event terms are Agreements with `purpose = 'sourcing'` (never asked during onboarding).
- Bidders: `services/sourcing/bidders.ts` — `suggestBidders` (approved, category, risk, scorecard), `addBidders`, `addOutsideBidder` (a supplier with `vendors.bidder_only`, created by `createVendor`; short `registerBidder` reuses `registrationIdFor`/`prefillOf` from applications), `sendInvitations` (event → PUBLISHED), `respond` (terms + conflict declaration), clarifications (`askQuestion`, `publishAnswer` — shared with all bidders, asker hidden). Bidders see only `eventForBidder` (no estimate, targets or other bidders).
- Sealed bids: `services/sourcing/submissions.ts` — `envelopesOf` / `nextEnvelope`, `submitOffer` (content in `sealedJson`, SHA-256 receipt, versions), `confirmOpening` (committee quorum `rules.openingQuorum`, permission `sourcing.open`), technical scoring (`saveScores`, `finishTechnical` with event `scoring` criteria/pass mark), `openedOffers` comparison, `startFromSealed` (reverse auction start prices). Bid files are documents `SOURCING_BID`; `assertBidFileReadable` (documents route) keeps them sealed until opened. Never return submission content before its `openedAt`.
- Live reverse auction: `services/sourcing/live.ts` — `placeBid` (event row locked per bid; own-last-bid step, start price ceiling, earlier bid wins ties, `CONFIRM_BID` for large drops, auto-extension to now + N minutes), append-only hash-chained `sourcing_bids` (`verifyChain`, `bidLogCsv`), `phaseOf` / `syncLive` (status follows the server clock; job `sourcing.live` every minute also sends start reminders), controls (`pauseAuction` / `resumeAuction` / `extendAuction`, strike-out = `requestStrike` + `confirmStrike` by a different person), views `buyerLive` / `bidderLive` (bidders see only their rank, plus best price / ladder by `rules.visibility`; never names). Messages to bidders reuse `publishAnswer` (announcement).
- Live updates: `lib/liveHub.ts` (`publishLive` / `subscribeLive`, server-sent events + Postgres NOTIFY; the message only says "changed"); web hooks `useLive` / `useCountdown` in `web/src/lib/live.ts`. Screens: `LiveMonitor` (`pages/sourcing/EventLive.tsx`) and `LivePanel` in `BidderEvents.tsx`.
- Supplier portal: `routes/supplierSourcing.ts` (`supplierSourcingRoutes`, mounted in vendorPortal); screens `pages/sourcing/BidderEvents.tsx`; bidder-only suppliers see only Sourcing events in `SupplierFrame`. Buyer screens: `pages/sourcing/EventBidders.tsx`, `pages/sourcing/EventSealed.tsx` (scoring sheet, sealed offers, opening, technical evaluation, comparison); the bidder's offer form is `OfferPanel` in `BidderEvents.tsx`. New-vendor and outside-bidder forms share `SupplierContactModal`.
- Award: `services/sourcing/awards.ts` — `resultsFor` (each lot's candidates, best first: live bids, else opened sealed prices), `proposeAward` (winner or split by share, must total 100; `reason` when not all to rank 1 and `awardReason` is on; event → AWARD_PENDING), its own approval flow (subject `sourcing_award`; levels `approvalLevels(t, 'award')`, rule fields `award.value` / `award.notBest` / format / category; the proposer can't approve), `finalizeAward` (→ AWARDED; letters `sourcingAwardWin` / `sourcingAwardWinNew` / `sourcingAwardRegret`; bidder-only winners lose `bidderOnly` and start full onboarding; approved winners get an ERP award message), `releaseAwardsFor` (called by workflowEngine when a supplier is approved), `awardView` (buyer) and `bidderResult` (bidder's own result only). Screen: `AwardCard` (`pages/sourcing/EventAward.tsx`).
- ERP award messages reuse the order outbound pipeline: `queueAwardMessage` (→ `queueStandaloneMessage`) in `services/orders/outbound.ts` (kind `AWARD`, webhook event `sourcing.award.approved`, Oracle `awardUrl`), `po_messages` rows with `eventId` / `vendorId` and no `poId`.
- Tests: shared event setup in `server/tests/sourcingHelpers.ts` (`eventWithBidders`, `closeBidding`, `lastMail`, `inHours`).
- Routes: `routes/sourcing.ts` — `sourcingAdminRouter` (Administration → Sourcing, incl. `/approval` and `/approval?kind=award`) and `sourcingRouter` (404 unless on). Screens: `pages/admin/Sourcing.tsx`, `pages/sourcing/` (Events, EventDetail); shared bits in `components/Sourcing.tsx` (`RuleInput`, `EventStatus`, labels).

**Approval flows other than suppliers** (sourcing events and awards):
- One generic engine: `server/src/services/approvalFlow.ts` (`startFlow`, `decideFlow`, `flowView`, `cancelFlow`, `waitingFor`, `sweepOverdueFlows` in the `sla.sweep` job), table `flow_steps` (subject type + id). Each subject registers a handler (`registerFlowSubject`: describe, approved, returned, blockedFor).
- Levels are `WorkflowLevel`s like the onboarding flow; who may act reuses `approvers.ts`; rules reuse `lib/conditions.ts`.
- Screens: levels editor and tester `LevelsEditor` / `FlowTester` (`pages/admin/config/LevelsEditor.tsx`) — used by the onboarding Approval flow tab, and through `ApprovalLevelsCard` (`components/ApprovalLevelsCard.tsx`) by Administration → Sourcing (event and award flows) and Contracts. Server side: `approvalSetupFor` / `saveFlowLevels` (`routes/approvalAdmin.ts`). Decisions: `FlowPanel` (`components/ApprovalFlow.tsx`), which reuses `ApprovalTimeline`.
- Excel helpers for every import: `lib/excel.ts` (`cellValue`, `colName`); uploads: `excelUpload` in `lib/upload.ts`.

**Module configuration** (shared by Sourcing and Contracts — any new module uses it too):
- `server/src/lib/moduleConfig.ts`: `defineModule({ name, feature, settingsKey, kindsKey, kinds, options, areas, rules, licensedKinds?, keep? })` gives the layers plan/licence feature → workspace switch → kinds → options (`requires` another plan feature; `available: false` = coming later) → rule defaults and locks → `resolveRules`. Also `levelSchema` / `checkLevels` for approval levels.
- The kinds are sent and saved under the module's own key (`formats` for Sourcing, `types` for Contracts).
- Screen: one `ModuleSettings` (`web/src/components/ModuleSettings.tsx`) for every module's Administration page; module-specific cards go in `children`.
- A rule can carry `feature` (a plan feature it only makes sense with, e.g. `collab` for price tolerance, spend warning, unused after): without it the rule is not shown or applied. Options that need another product (`onboarding`, `collab`) are not shown without it; options needing `ai` / `erp` show a "Needs …" badge.

**Modules and plans**:
- `onboarding` is a feature (default on) and `contracts` and `invoices` add-ons in `lib/features.ts`; `requires` makes collab and sourcing need onboarding. Plan `contracts` = Contracts without onboarding.
- Paid (invoiced) plans: `PAID_PLANS` in `lib/plans.ts` (every plan but the trial) — billing prices, platform invoices and automatic invoicing use it. The platform console takes plans from `/api/platform/plans` through `usePlans()` / `PlanBadge` (`web/src/platform/session.tsx`); never type plan names on the web side.
- On-prem Contracts-only licence: `npm run licence -- issue … --contracts --no-onboarding`.
- `moduleGuard` (`lib/modules.ts`) answers 404 `NO_ONBOARDING` for onboarding APIs when onboarding is off; the web hides those menus (`StaffShell`) and `/staff` opens the first screen for the plan (`StaffHome`).

**Contracts** (supplier and customer contracts):
- Configuration: `server/src/services/contracts/config.ts` (`CONTRACT_TYPES` with number prefix and directions BUY/SELL, `OPTIONS`, `RULES`) — use `contractsOn` / `typeOn` / `optionOn` / `contractRules` / `assertContractsOn`; never read `settings.contracts` by hand.
- Parties: `services/contracts/parties.ts` — light records (SUP-/CUS- codes), look-alike check, link to an onboarded supplier (`linkVendor`) or `onboardParty` (uses `createVendor`), Excel import.
- Contracts: `services/contracts/contracts.ts` — one `check()` for create, edit and import (type, direction, party kind, dates, locked rules, owner, master agreement); drafts → `markSigned` (needs a signed copy) → ACTIVE → EXPIRED / TERMINATED; only `ACTIVE_EDITABLE` fields change once active; files `contract_files`; nightly `runContractEndDates` (job `contracts.daily`).
- Routes: `routes/contracts.ts` (`contractsAdminRouter`, `contractsRouter`, `partiesRouter`). Permissions `contracts.view` / `contracts.manage`; role `CONTRACT_MANAGER`.
- Screens: `pages/contracts/` (Contracts, ContractDetail, ContractForm, Parties), `pages/admin/Contracts.tsx`; shared bits in `components/Contracts.tsx` (labels, `PartyForm`, `NewPartyModal`, `useContractSetup`).
- Clause library and templates: `services/contracts/library.ts` (built-in India + GCC clauses and templates, `ensureLibrary` seeds a workspace on first use; clauses with the same `group` are one clause per jurisdiction IN / AE / SA / ALL), `services/contracts/templates.ts` (clause and template CRUD, Word templates: `wordFields` / `saveWordTemplate`, `templatesFor`). Tables `contract_clauses`, `contract_templates`. Permission `contracts.templates`; role `LEGAL`.
- Merge fields: one catalogue in `services/contracts/fields.ts` (`MERGE_FIELDS`, `fieldValues`, `fill`, `amountInWords` — lakh/crore for INR). Written `{{contract.number}}` in clauses, headings and Word files; unknown fields are refused on save. Never add a field anywhere else.
- Drafting: `services/contracts/drafting.ts` — `startDraft` (template + jurisdiction → `contracts.draft`), `saveDraft` (standard / fallback wording always taken from the library, `custom` = edited → `nonStandard`; fallback → `fallback`), `generateDocument` (built with `docx`, or the Word file filled with docxtemplater; PDF via `integrations/office` = headless LibreOffice, optional), `draft.version` vs `generatedVersion` = document out of date (`touchDraft` on contract edits).
- Internal approval: the generic flow engine, subject `contract`; levels in `settings.contracts.approval` (default levels use Contract Approver instead of Finance Manager when onboarding is off) (`contractApprovalLevels`, rule fields `contract.value/type/direction/nonStandard/fallback/category`). Statuses DRAFT → IN_APPROVAL → APPROVED → WITH_PARTY → AGREED → SIGNING → ACTIVE; `reopenDraft` withdraws or reopens. People without `contracts.view` may open a contract they are asked to approve.
- Our company on documents: `companyDetails(t)` (settings.contracts.company, falling back to billing details).
- Screens: `pages/contracts/Library.tsx` (ClauseLibrary, TemplatesList, TemplateEditor), `pages/contracts/Drafting.tsx` (`DraftingCard`, `ReopenButton`), wording boxes with a field picker `components/MergeFields.tsx` (`WordingBox`, `Wording`).
- Uploads: `storeUpload(..., { types })` accepts Word .docx only when a caller allows it (contract files, templates); `contractUpload` multer in lib/upload.ts.
- Review by the other party: `services/contracts/negotiation.ts` — `shareForReview` (version rows `contract_versions`, status WITH_PARTY), reviewers by email link + code (`contract_reviewers`: link and session stored as SHA-256, cookie `vg_c`, code limits like supplier sign-in), `reviewView` / `partyComment` / `partyUpload` / `partyRespond` (ACCEPT → AGREED), staff `staffComment` (internal notes) and `decideComment` (accepting proposed wording puts it into the draft as custom wording → DRAFT). Onboarded suppliers see shared contracts in their portal (`vendorContracts`).
- One set of routes for the other party: `reviewRoutes()` in `routes/contractReview.ts`, mounted at `/api/review/session` (link + code) and `/api/vendor/contracts/:id` (supplier portal). One screen: `ContractReview` (`pages/contracts/Review.tsx`, English + Arabic `review.*`). Staff cards: `NegotiationCard` / `SigningCard` (`pages/contracts/Negotiation.tsx`).
- E-signature: connectors in `integrations/esign/` — `email` kind (DocuSign JWT + Connect HMAC, Adobe Acrobat Sign v6, Zoho Sign, Digio for Aadhaar eSign / DSC) and `link` kind (UAE PASS, built-in `test` which adds a certificate page). Credentials sealed in `settings.contracts.esign` (`sealCredentials` / `esignView` never returns secrets). `services/contracts/signing.ts`: `sendForSignature` (other party signs first, then us; table `contract_signatures`, status SIGNING), link signing `startSigning` → provider → `/api/esign/return/:sig/:nonce` → `finishSigning`, email providers via `/api/esign/webhook/:tenant/:provider` (raw body, before CSRF) + job `contracts.esign` every 15 min, `complete` stores the SIGNED file and activates the contract. Connector tests run against recorded answers (`tests/contractsSigning.test.ts`); verify each against the provider's sandbox before going live.
- Managing signed contracts: `services/contracts/manage.ts` — amendments are contracts of type `amendment` (prefix AMD, `typeInfo()`, not an admin-chosen type) under the contract they change, with `contracts.amends`; they reuse drafting/approval/review/signing, and `onSigned()` (the one hook called by `markSigned` and e-signature `complete`) applies them (`applyAmendment`) or sends supplier contracts to the ERP. Obligations (`contract_obligations`, recurrence, reminders) and renewal / notice alerts (`contracts.alerts`, once each) run in `runContractReminders` (job `contracts.daily`). Agreed prices (`contract_prices`, Excel import) and `priceCheck()` for purchase orders and supplier invoices (rule `priceTolerance`); screen `PriceCheckCard` (`components/PriceCheck.tsx`). ERP: `queueStandaloneMessage` in `services/orders/outbound.ts` (kind `CONTRACT`, event `contract.activated`, Oracle `contractUrl` as a BLANKET agreement) — shared with sourcing awards. Built-in library additions reach existing workspaces through `ensureLibrary` (clauses by group + country, templates by `builtInKey`). Screens: `pages/contracts/Manage.tsx` (`AmendmentsCard`, `AmendsCard`, `ObligationsCard`, `PricesCard`, `ErpCard`, `ObligationsList`).
- Reading uploaded contracts: `services/contracts/reading.ts` — `textOf` (docx via PizZip with a size limit against zip bombs, PDF via unpdf; scans give no text and are refused), `maskText` (party names and identifiers through `pseudonymise`, plus emails, phones, tax ids, accounts, amounts and dates → `[PARTY-n]`, `[AMOUNT-n]`, `[DATE-n]`…), `readContract` (AI only when the option `aiExtraction` is on **and** a provider is set; `leaks()` refuses to send; values are put back locally; `contract_readings.sent_to_ai` = “What the AI saw”, null for local readings) and `applyReading` (through `updateContract`, so the same edit rules apply). Readers: `integrations/ai/contractReader.ts` (`localReader` rules, `anthropicReader` with a forced tool that may only answer with placeholders). **Never send unmasked contract text to the AI.** Screen: `ReadingCard` (`pages/contracts/Insights.tsx`).
- Reports: `services/contracts/reports.ts` (`contractReport`, cached a minute as `contracts:<tenantId>:report`; `contractReportXlsx` text cells only). Screen `ContractReports` (`/staff/contract-reports`, `pages/contracts/Insights.tsx`).
- Contract watch (the contract-watching agent, step 1): `services/contracts/watch.ts` — `watchSignals` (DECIDE renewal / notice, PRICE via `priceBreaches` in reports.ts, SPEND from purchase orders since the start, OVERDUE party obligations, SUPPLIER hold / high risk, OWNER missing, IDLE no orders) from data only — no contract text, no AI; `syncWatch` keeps one `contract_suggestions` row per contract + kind + key (period / threshold), resolves ones whose reason has gone, wakes snoozed ones; `decideSuggestion` (USE with an action from `WATCH_KINDS`, DISMISS with a reason, SNOOZE ≤ 180 days, REOPEN; audited on the contract). Runs in `contracts.daily` (`runWatch`) and after PO imports (`watchSuppliers`). Urgent ones: one email per owner per run; weekly digest on `digestDay` (once a day, audit `CONTRACT_WATCH_DIGEST`). With the `watch` option on, the old renewal / notice emails in `runContractReminders` are skipped. Rules `decisionDays`, `spendWarnPct`, `idleMonths`, `digestDay` are `workspace` rules (no lock). Screens: `ContractWatchList` (`/staff/contract-watch`), `ForReviewCard` and `SuggestionItem` (`pages/contracts/Watch.tsx`). Nothing is ever sent to the other party from here.
- Contract watch step 2: `services/contracts/decisionPack.ts` — `buildPack` (term / notice, orders via `contractOrders` in watch.ts, `priceBreaches`, obligations kept, supplier risk / hold / `scorecardFor`, amendments, earlier decisions) and `recommend` (RENEW / RENEGOTIATE / END for DECIDE, IDLE, SUPPLIER; ACT otherwise); `packFor` stores pack + summary on the suggestion. Summary: `integrations/ai/watchWriter.ts` (`rulesWriter`, `anthropicWatchWriter`) — the AI gets only `aiFactsOf` (bands, counts, yes/no, reasons without names; [CONTRACT] / [PARTY]), `leaks()` against `identifiers()` (lower case, ≥ 4 chars) before sending, `sent_to_ai` kept; option `watchSummary` (requires `ai`). Drafts `draftFor` (chase, priceQuery, renegotiate, nonRenewal) are written locally with real names and never sent by VendorGate (Copy / Open in my email); audited `CONTRACT_WATCH_DRAFTED`. `watchOutcomes` feeds Reports. Screens `DecisionPack` / `DraftModal` in `pages/contracts/Watch.tsx`. Test helpers `tests/contractsHelpers.ts`.
- Contracts migration (bringing existing contracts in): `services/contracts/migration.ts` — `unpack` (.zip with limits `ZIP_LIMITS`: 500 files, 25 MB each, 300 MB total; folders / hidden / __MACOSX skipped), `matchName` (contract number in the file name, else a reference of 4+ letters/digits; several → inbox), `bulkFiles` (check, then `?commit=1`; duplicates by SHA-256; every file through `storeUpload`), inbox `contract_inbox` (`inboxAttach`, `inboxNewContract` = draft with the file as SIGNED copy, then `readContract`; `inboxRemove`), `bulkRead` (unread Word / PDF files, 20 per call; failures leave an empty local reading so scans aren't retried), `readingReview` / `useReading`, `migrationStatus` (checklist). Files attach through `attachStored` (contracts.ts), shared with uploads. Active contracts may have **empty** `FILL_IF_EMPTY` fields (end date, value) filled in; once set they change only by amendment (`editableFields`). Excel: contracts import column **Master agreement** (number or reference, or an earlier row's reference); obligations import `obligationsTemplate` / `importObligations` (manage.ts). Upload limits `bulkContractUpload` (25 files × 50 MB). Screen `ContractMigration` (`/staff/contract-migration`, `pages/contracts/Migration.tsx`, contracts.manage).
- Pilot checklist: `docs/CONTRACTS-PILOT.md`. Load/security: `tools/loadtest/contracts_setup.py` (5,000 contracts), `pilot.js` contracts + reviewer scenarios, `contracts_fixture.py` used by `sec.py` section 13 and `authz.py`.

**Invoices** (add-on `invoices`, any plan — accounts payable):
- Configuration: `server/src/services/invoices/config.ts` (`defineModule`, kinds = bases `po` / `contract` / `nonPo`; options bulkUpload, excelImport, touchless, creditNotes, debitNotes; rules priceTolerance, costCentre, touchlessBasis, touchlessUpTo, pushMode, debitNoteEmail, dueDays). Use `invoicesOn` / `basisOn` / `optionOn` / `invoiceRules` / `assertInvoicesOn`; never read `settings.invoices` by hand. Permissions `invoices.view` / `invoices.capture` / `invoices.manage`; roles AP_CLERK, INVOICE_APPROVER, INVOICE_VIEWER (`feature: 'invoices'`). `PERMISSION_FEATURE` may list several products (any of): `invoices.manage` = collab or invoices.
- One invoice record for the portal and AP: `supplier_invoices` (`kind` INVOICE / CREDIT / DEBIT, `source` PORTAL / AP / BULK / EXCEL, `partyId`, `contractId`, coding on lines, `erpStatus` READY → SENT → IMPORTED / FAILED, `file`). Suppliers are **parties** (shared with Contracts; `parties.ap` holds the ERP supplier / site, terms, default coding, accounts email). Switching the add-on on links portal invoices to their supplier's party (`linkInvoicesToParties`).
- Checks: one `checkInvoice` in `services/invoices/checks.ts` for the portal and AP (PO lines / receipts / earlier invoices, contract prices / value / term, coding and valid combinations, notes against an invoice, duplicates, supplier hold, India e-invoice and GST type). Never add a check anywhere else.
- Record: `services/invoices/record.ts` — `saveDraft` (notes inherit the related invoice's entity and currency; DEBIT numbers `DN-YYYY-…`; party coding defaults), `submitDraft` (PDF needed except DEBIT / EXCEL), `routeInvoice` (approval matrix → touchless → single decision), `decideInvoice`, `cancelInvoice`. The portal layer `services/collab/invoices.ts` only wraps these.
- Approval matrix: the generic flow engine, subject `invoice`; a `WorkflowLevel.assignee` (`costCentreOwner`) sends a level to the owner of the invoice's main cost centre (`FlowHandler.assigneeFor`; the role covers when there is none). `LevelsEditor` shows "Goes to" only when a flow offers assignees.
- Code lists: `services/invoices/codes.ts` (`invoice_codes`; ENTITY, ACCOUNT, COST_CENTRE, PROJECT, TASK, TAX, TERMS, COMBINATION). From Oracle (`apCodesUrl`, suppliers `apSuppliersUrl`, nightly job `invoices.erp`), the API (`POST /api/v1/invoice-codes`) or Excel; maintained here: `usable` and cost-centre `ownerId` only for ERP codes.
- ERP: `services/invoices/erp.ts` — `buildInvoiceMessage` / `oracleInvoice` (Payables Open Interface; notes as negative amounts; DIST_CODE_CONCATENATED from `accountFormat`; ATTRIBUTE1 = VendorGate id) through `queueStandaloneMessage` (shared with awards and contracts). `pushMode` automatic or manual (Ready for ERP). Results come back via `POST /api/v1/invoices/results` or `apResultsUrl` (`recordErpResults`: imported / rejected / holds). Payments by party ERP code (`recordPayments`).
- Debit notes: PDF and email in `services/invoices/notify.ts` (`registerAttachment('debitNote')` — the email outbox stores attachment refs and rebuilds the file at send time).
- Capture: `services/invoices/capture.ts` (PDF on drafts, bulk upload with PO number in the file name, Excel); reports `services/invoices/reports.ts` (cached a minute).
- API keys: one `apiKeysRouter` (`routes/apiKeys.ts`) mounted at `/api/purchasing/api-keys` and `/api/admin/api-keys`; one `ApiKeysCard` (`components/ApiKeys.tsx`). The ERP API answers with collab or invoices; order endpoints still need collab.
- Routes: `routes/invoices.ts` (`invoicesAdminRouter`, `invoicesRouter` at `/api/staff/invoices`). Screens: `pages/invoices/` (Invoices + Ready + Payments, InvoiceDetail, InvoiceForm, Reports, Codes) at `/staff/ap/...`, `pages/admin/Invoices.tsx`; shared bits in `components/Invoices.tsx` (`LinesEditor`, `CodeLists`, badges, `useInvoiceSetup`). With the add-on on, Purchasing's own invoice and payment menus give way to it. Parties work without Contracts (`/api/staff/parties/setup`, `usePartySetup`).
- Duplicate check (step 2): the configurable algorithm `invoiceDuplicates` in `services/invoices/duplicates.ts`, called only from `checkInvoice`. Number key / serial (`numberKey`, `numberCore` — the last digit run that isn't a year or FY), `slipKind`, look-alikes, `panOf`; rules H1 same number, H2 same IRN (fixed), H3 same PDF, P1–P6 near matches, each Block / Warn / Off; checks carry `rule` and `refs`. “Not a duplicate” = `clearDuplicates` (record.ts, `supplier_invoices.duplicate_cleared`), only for warnings. Screen `DuplicatesCard` (`pages/invoices/Duplicates.tsx`).
- Email inbox (step 2): `services/invoices/inbox.ts` — address `invoices-<slug>-<token>@INBOUND_EMAIL_DOMAIN` via the webhook `/api/inbound/email/<INBOUND_EMAIL_SECRET>` (`routes/inboundMail.ts`: raw MIME, Mailgun / SendGrid multipart, Postmark JSON) or a mailbox over IMAP (job `invoices.inbox` every 5 min; password encrypted). `ingestMail` records each message once (`invoice_mails`), matches the sender (`partyForSender`, then GSTIN, then the PO), reads the PDF (`reading.ts` `readInvoiceText`, no AI) and makes drafts through `draftFromFile` / `poFinder` / `sameFile` in capture.ts (shared with bulk upload). Its matching settings are the algorithm `invoiceInbox`. Screens: `pages/invoices/Inbox.tsx`, `InboxCard` in `pages/admin/Invoices.tsx`.
- Forward for approval (step 2): `forwardFlow` in the generic flow engine (approvalFlow.ts; `flow_steps.forwarded_by_id` / `note`) — in front of the pending level, or a new cycle ending with the forwarder's decision (`returnTo`); invoices use `forwardInvoice` (record.ts). Screen `ForwardModal`; the timeline shows “Forwarded by … : question”. People asked to approve open the invoice without invoice permissions (`/staff/invoices/setup` is open to staff).
- Tests: `server/tests/invoices.test.ts` (own workspace), step 2 `invoicesStep2.test.ts`, portal + add-on in `collab.test.ts`, browser `e2e/invoices.spec.ts`.

**Public API and events** (`@integrata/api-kit`):
- `/api/v1` (`routes/erpApi.ts`): keys from `newApiKey('vg')` (`routes/apiKeys.ts`), checked by `bearerAuth`; `Idempotency-Key`
  on writes (`idempotency` + `services/apiIdempotency.ts`, table `api_idempotency`, 24 h). Input schemas are named exports of
  erpApi.ts and also describe the API: `routes/openApi.ts` → `/api/v1/openapi.json`; `tests/webhooks.test.ts` fails on a
  breaking change against `docs/openapi.json` (regenerate after an intended change with `UPDATE_OPENAPI=1`).
- Webhooks (Administration → Integrations, `components/Webhooks.tsx`): `services/webhooks.ts` — `WEBHOOK_EVENTS` catalogue,
  `publishEvent` (envelope, one `webhook_deliveries` row per subscribed endpoint, job `webhook.deliver`), retries by the
  kit's schedule in `webhooks.sweep` (every minute), resend, test (`webhook.tested`), the receiver's own secret allowed.
  Events: `purchase_order.issued` / `.revised` from the importer (`announcePo`), the order messages
  (`publishFor` in orders/outbound.ts: accepted, shipment created / cancelled, invoice approved). Purchase order data is
  `purchaseOrderData` — typed by the kit's shared `PurchaseOrderData` contract that Quayly reads with; never change its shape
  here, add optional fields in the kit.
- Outbound addresses (ERP connector and webhooks) go through the kit's `checkTarget` (`assertSafeTarget` in drivers.ts).

**Freight with forwarders on Quayly** (collab; the C&F agent's Quayly):
- Forwarder link, both directions (`services/freight/forwarders.ts`, Administration → Integrations → Freight forwarders, `components/Forwarders.tsx`):
  - out: a webhook endpoint subscribed to `FORWARDER_EVENTS`;
  - in: `/api/v1/inbound/quayly/<token>` with its own sealed secret. It is mounted in app.ts before the JSON parser (raw, 8 MB) and handled by the API kit's `inboundEvents`;
  - the party: the forwarder as a supplier, for its freight invoices.
- Readiness notices (`services/freight/readiness.ts`, RN-YYYY-0001):
  - the supplier sends one from the portal (`ReadinessCard` in `orders/freight.tsx`, English and Arabic `ready.*`);
  - the event `readiness_notice.submitted` / `.cancelled` goes by subscription.
- Freight enquiries (`services/freight/enquiries.ts`, FE-YYYY-0001): `enquiryDraft` starts from the orders and the readiness notice.
  - Directed events go only to the chosen forwarder: `publishEvent(..., { endpointId })` with `freight_enquiry.requested` / `.cancelled` and `freight_quotation.accepted`.
  - Statuses: REQUESTED → QUOTED → ACCEPTED, or CANCELLED.
- Inbound (`services/freight/inbound.ts`; each delivery once, `forwarder_deliveries`):
  - `freight_quotation.sent` → `freight_quotations` (a revision supersedes the earlier open one);
  - `transport_document.issued` → `transport_documents` on the orders and their shipment notices;
  - `freight_invoice.issued` → `freight_invoices`, filed as an AP draft through `draftFromFile` (source FORWARDER) when Invoices is on and the forwarder has a party.
- Data shapes are the API kit's shared contracts — never re-type them here.
- Screens:
  - Purchasing → Freight (`pages/orders/Freight.tsx`: list, new enquiry, detail with quotation options and accept)
  - `FreightCard` on the order page
- Tests: `tests/freight.test.ts` (stand-in Quayly), `e2e/freight.spec.ts`.

**Configurable algorithms** (any rule set VendorGate runs on its own — standing rule from the product owner: such algorithms must be configurable and documented):
- `server/src/lib/algorithms.ts`: `defineAlgorithm({ key, name, module, summary, runs, steps, params, rules, examples, notes, enabled })` → `resolve(t)` (the checks read parameters and each rule's action from here — never hard-code a threshold), `save` (zod; locked rules refused; changes listed for the audit), `view`, `markdown`. Stored in `settings.algorithms[key]`.
- Administration: `routes/algorithms.ts` (`/api/admin/algorithms`, `/:key`, `/:key/document.md`; audit `ALGORITHM_CHANGED`); one `AlgorithmCard` (`web/src/components/AlgorithmCard.tsx`) shows how it works, settings, rules and “Download as a document”.
- Documentation: `docs/ALGORITHMS.md` is generated from the definitions (`npm run -w server docs:algorithms`); a test fails when it is out of date. Register new algorithms in `routes/algorithms.ts` and `scripts/algorithmsDoc.ts`.

**Shared helpers for lists, numbers and files**:
- Numbers: `lib/numbering.ts` (`nextYearlyNumber` PREFIX-YYYY-0001, `nextRunningCode` PREFIX-00001; advisory-locked) — sourcing events, contracts, parties.
- Excel templates and reading: `lib/excel.ts` (`sheetTemplate`, `readSheet`, `cellValue`, `colName`); screen `ExcelImportModal` (`components/ExcelImport.tsx`, check first, then import).
- Stored files: `storeUpload(tenantId, folder, file)` and `sendStoredFile(res, doc)` in `integrations/storage` (the kit's `createStorage`, configured there — change behaviour in the kit).
- History cards: `HistoryCard` (`components/HistoryCard.tsx`).

**Sign in with Integrata** (step 5 — the Integrata account service, `integrata-platform/apps/account`):
- One account for every Integrata product. The OpenID Connect work, the routes and the matching rules are the server kit's
  (`integrataSignIn`, `integrataRoutes`, `matchIntegrataUser`, `companyToLink`) — never re-write them here.
- `services/integrata.ts`: `integrataOn` (env `INTEGRATA_ISSUER` / `_CLIENT_ID` / `_CLIENT_SECRET`; never on-prem),
  `linkWorkspace` / `unlinkWorkspace` (`tenants.integrata_org_id`, settings `integrata`), `staffFor` (users by
  `users.integrata_sub`, else once by confirmed email; nobody created; `requireMfa` workspaces need two-step at Integrata).
- `routes/integrataAuth.ts`: the kit's routes at `/api/auth/integrata` (sessions are `sso: true`) and Administration →
  Sign-in (`/api/admin/integrata`: link status, passwords for everyone / admins / off, unlink). Password sign-in refusals
  go through `passwordRefusal` in staffAuth.ts (SSO and Integrata). Screens: the button in `Login.tsx` and
  `AcceptInvite.tsx`, `IntegrataSection` in `pages/admin/SignIn.tsx`. Tests: `tests/integrata.test.ts`.

**Sign-up alert to the platform owner**: `platform/signup.ts` sends the kit's `newTenantAlert` to Platform → Settings
"Notify about sign-ups" and `PLATFORM_ALERT_EMAILS` (same alert in Quayly and SmartAppt Gold).

**Creating suppliers**: `server/src/services/vendors.ts` (`createVendor` with `prefill` / `approved`).
- Used for invites, Excel invites, approved imports and accepted applications.

**Self-registration** ("Become a supplier" links):
- Rules: `server/src/services/applications.ts`.
- Public pages share `SupplierPublicCard` with the invitation sign-in.

**Duplicate check:** `server/src/services/duplicates.ts`.
- Every profile write uses `withIdentity(profile)`.

**Form and document rules:** `server/src/lib/profileEngine.ts`.

**Performance** (load-tested November 2026 — `tools/loadtest/`):
- Lists are paged on the server: the vendor list takes `page` / `pageSize` (50, max 200) and returns `total`; pickers use `/staff/vendors/options`. Screen: `Pager` (`@integrata/ui`). Never return a whole table to the browser.
- Short-lived figures: `cached(key, ttl, fn)` in `lib/cache.ts` (dashboard, "needs attention" via `approvedVendorFlags` in lifecycle.ts, AI peer comparison). Keys start `vendors:<tenantId>:`; `onAudit` in `lib/audit.ts` drops them when a vendor changes.
- Auctions rank from each bidder's best bid in SQL (`bestBids` in live.ts) — never load the whole bid history per request.
- Don't write on read (opening a supplier recalculates risk but only writes when it changed, and never bumps `updated_at`).
- `DATABASE_POOL_MAX` sets connections per API instance; rate limits are per instance (in memory).

**Security rules** (tested by `tests/hardening.test.ts` and `tools/loadtest/sec.py` / `authz.py`):
- Every CSV goes through `toCsv` (lib/erpMapper.ts), which neutralises formulas; Excel exports write text cells only.
- URLs from outside (ERP attachments, logos) must be http(s); error responses list at most 20 problems; `/api` answers are `no-store`.
- Someone not invited to an event gets 404 before any other check (no hint that it exists or is running).
- Supplier sign-in codes: 5 tries per code, 3 codes a minute / 10 an hour, 20 wrong codes a day per supplier.

## Other conventions

- Every change ships with tests:
  - server: `cd server && npx vitest run`
  - browser: `npx playwright test`
- User-facing text is plain English. Supplier-facing text also needs Arabic (`npm run i18n:check`).
- zod 4 (one copy, shared with the kits). Plain-English default messages come from server-kit (`plainMessage`).
  - Records keyed by an enum need every key in zod 4; use `z.partialRecord` when keys may be missing.
  - `z.record` takes the key schema first.
  - Custom messages use `{ error: '…' }`.
- Schema changes:
  1. Edit `server/src/db/schema.ts`.
  2. Run `npx drizzle-kit generate --name <what>`.
  3. Migrations run on deploy.
