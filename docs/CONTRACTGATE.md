# ContractGate — moving Contracts out of VendorGate

Status: plan. Nothing has moved yet.

## Decisions (product owner, 23 December 2026)

| Question | Decision |
|---|---|
| Shape | A separate Integrata product: own repo, database, deployment and sign-in |
| Existing data | Only test and demo contracts exist, so there is no data migration |
| Contracts inside VendorGate | A summary and a link. Drafting, approval, review and signing happen only in ContractGate |
| Name | ContractGate (repo `contractgate`) |

ContractGate must work fully with no VendorGate. VendorGate must work fully with no ContractGate. Following the
Integrata Standard (4.4), the two talk only through public APIs and events and never read each other's database.

## Who owns what

| Thing | ContractGate | VendorGate |
|---|---|---|
| Contracts, clauses, templates, reviews, signatures, obligations, prices, watch | Owns | Read-only copy of signed contracts and their prices |
| E-signature connectors, contract reading (masked AI) | Owns | Removed |
| Business partners | Its own `parties` table | Keeps its own: Invoices and Freight depend on it |
| Suppliers: status, hold, risk, scorecard | Read-only copy on the linked party | Owns |
| Purchase orders | Read-only copy, for spend and price checks | Owns |
| Contract message to the customer's ERP | Webhook (`contract.activated`) for customers without VendorGate | Keeps its connector: a received contract goes through the existing outbound queue |

Local copies mean that neither product stops when the other is down. An order or invoice price check, for example,
never waits for a call to ContractGate.

A party and a supplier are joined by the **VendorGate supplier code**, never by a database id.

## The link

One link per pair of workspaces, set up in Administration → Integrations on both sides. It works like the Quayly link:
signed events both ways, each delivery applied once, retries and a delivery log.

| From | Event | Used for |
|---|---|---|
| ContractGate | `contract.activated`, `contract.amended`, `contract.expired`, `contract.terminated` | VendorGate's copy: party code, dates, value, currency, prices, link to open it |
| ContractGate | `contract.review_requested` | "Contracts to review" in the VendorGate supplier portal |
| VendorGate | `supplier.approved`, `supplier.updated`, `supplier.held`, `supplier.released` (new) | Party details, contract watch, decision pack |
| VendorGate | Purchase order with unit prices (new, sent only to the linked ContractGate) | Spend against value, prices above contract, no orders placed |

Today's `purchase_order.issued` / `.revised` carry no unit prices, and forwarders subscribe to them. Prices must not be added
there: ContractGate gets its own directed event, as freight enquiries already do.

Calls: ContractGate asks VendorGate to onboard a party (`POST /api/v1/suppliers`, new). When a link is first made,
each side reads the other's current records through paged lists, because events only cover what happens afterwards.

People move between the two with Sign in with Integrata, so the link in VendorGate opens the contract directly.

Data shapes go into `@integrata/api-kit` (`contracts.ts`), once, for both sides.

## What the code depends on today

Contracts is about 3,800 lines of server code and 12 screen files. It relies on VendorGate in these places:

1. **Shared machinery** that ContractGate also needs. Standard: into a kit first, never copied.
   - server-kit: sessions, audit log, mailer, `defineModule`, numbering, approval flow engine with its approver and
     condition rules, and the file helpers Invoices borrows from Contracts (`unpack`, `textOf`, `amountInWords`)
   - ui: `ApprovalTimeline`, `LevelsEditor`, `ModuleSettings`, translations
   - Already in server-kit: storage, jobs, Excel, secrets, permissions, AI privacy, Integrata sign-in, two-step
2. **Supplier data**, read straight from the `vendors` table: `parties.ts`, `watch.ts`, `decisionPack.ts`,
   `negotiation.ts`, `manage.ts`. Replaced by the copy on the party.
3. **Purchase orders**, read by SQL joins: `watch.ts`, `reports.ts`, `decisionPack.ts`. Replaced by the order copy.
4. **VendorGate reading contract tables**: invoice checks, capture, views and ERP push; `priceCheck` on orders and
   invoices; `watchSuppliers` after a purchase order import; the supplier portal. Replaced by VendorGate's copy.
   `supplier_invoices.contract_id` then points at the copy.

## Steps

Each step ships on its own, and VendorGate keeps working throughout.

1. **Kits.** Move the shared machinery above into server-kit and ui; VendorGate switches to it. Its tests prove that
   nothing changed. Add the new event shapes to api-kit.
2. **ContractGate skeleton.** Sign-in, users, roles, administration, plans, audit, health check, deployment files.
3. **Move Contracts in.** Services, screens, e-signature, reading, help topics and the contract tests, with supplier and
   order data coming from its own copies. At this point it can be used and sold alone.
4. **Public API and events.** `/api/v1/contracts`, parties and prices; API keys, OpenAPI, webhooks.
5. **The link.** New supplier events and `POST /api/v1/suppliers` in VendorGate; VendorGate's contract copy; summary on the
   supplier page, price checks and the contract basis for invoices reading the copy. Tested with both products running.
6. **Remove Contracts from VendorGate.** Screens, routes, services, tables, the `contracts` add-on and the Contracts-only
   plan. Only after step 5 is live.

## To decide on the way

- **On-premises.** The current kit sells Contracts under VendorGate's licence. ContractGate needs its own kit and licence, or
  a joint one. Needed before step 6 if any on-premises customer has Contracts.
- **Price and plans** for ContractGate alone and for both together. Needed before step 2 is finished.
- **Accent colour.** The Standard asks each product to choose one that is not taken. Needed in step 2.
