/**
 * The public API's description (OpenAPI 3.1, from the same zod schemas the routes check) at /api/v1/openapi.json.
 * tests/openApi.test.ts compares it with docs/openapi.json and fails on a breaking change (the API kit's breakingChanges).
 */
import { z } from 'zod';
import { openApi, type ApiRoute } from '@integrata/api-kit';
import { canonicalPo } from '../services/orders/model.js';
import { resultInput } from '../services/invoices/erp.js';
import { CODE_KIND_KEYS } from '../services/invoices/codes.js';
import { InvoicesQuery, InvoiceUpdate, Payment, Receipt, SinceQuery, codesBody } from './erpApi.js';

const many = <T extends z.ZodTypeAny>(x: T, key: string) => z.union([x, z.array(x), z.object({ [key]: z.array(x) })]);
const T = { orders: ['Purchase orders'], ship: ['Shipments and receipts'], inv: ['Invoices and payments'] };

export const API_ROUTES: ApiRoute[] = [
  { method: 'post', path: '/purchase-orders', summary: 'Create or update purchase orders', description: 'Canonical JSON, or the Oracle EBS shape with ?format=oracle. Up to 500 per request.', tags: T.orders, body: many(canonicalPo, 'purchaseOrders'), idempotent: true },
  { method: 'get', path: '/purchase-orders/:poNumber', summary: 'Acceptance status of a purchase order and its lines', tags: T.orders },
  { method: 'get', path: '/acknowledgements', summary: 'Lines accepted since a time (for ERPs that poll instead of receiving webhooks)', tags: T.orders, query: SinceQuery },
  { method: 'post', path: '/receipts', summary: 'Goods receipts, matched to the supplier’s shipment notices', tags: T.ship, body: many(Receipt, 'receipts'), idempotent: true },
  { method: 'get', path: '/shipments', summary: 'Shipment notices created or cancelled since a time', tags: T.ship, query: SinceQuery },
  { method: 'get', path: '/invoices', summary: 'Supplier invoices decided since a time (default: approved)', tags: T.inv, query: InvoicesQuery },
  { method: 'put', path: '/invoices/:id', summary: 'Record the ERP’s invoice id and due date', tags: T.inv, body: InvoiceUpdate, idempotent: true },
  { method: 'post', path: '/invoices/results', summary: 'Import results for invoices sent from VendorGate (Invoices add-on)', tags: T.inv, body: many(resultInput, 'results'), idempotent: true },
  { method: 'post', path: '/invoice-codes', summary: 'Code lists for coding invoices (Invoices add-on)', tags: T.inv, body: codesBody(CODE_KIND_KEYS), idempotent: true },
  { method: 'post', path: '/payments', summary: 'Payments (remittances) with the invoices they settle', tags: T.inv, body: many(Payment, 'payments'), idempotent: true },
];

let cached: ReturnType<typeof openApi> | null = null;
export const apiDocument = () => (cached ??= openApi({
  title: 'VendorGate public API', version: '1.0.0', keyPrefix: 'vg',
  description: 'For ERPs and middleware. Authenticate with a workspace API key (Administration → API keys). Writes accept an Idempotency-Key header. Events go out as signed webhooks (X-Integrata-*), see Administration → Integrations → Webhooks.',
  routes: API_ROUTES,
}));
