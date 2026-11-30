/** Administration → Integrations → Webhooks (services/webhooks.ts). Workspaces with purchase orders (collab) only. */
import { Router, type NextFunction, type Request, type Response } from 'express';
import { z } from 'zod';
import { ah, HttpError } from '../lib/http.js';
import { requireStaff, staffCtx } from '../auth/session.js';
import { hasFeature } from '../services/limits.js';
import { createEndpoint, deleteEndpoint, deliveriesFor, eventsFor, listEndpoints, resend, rotateSecret, testEndpoint, updateEndpoint } from '../services/webhooks.js';

export const webhooksRouter = Router();
webhooksRouter.use(requireStaff('tenant.settings'), (req: Request, _res: Response, next: NextFunction) => {
  if (!hasFeature(staffCtx(req).tenant, 'collab')) return next(new HttpError(404, 'Not found'));
  next();
});

const Secret = z.string().trim().min(24, 'A signing secret needs at least 24 characters').max(200);
const Input = z.object({ name: z.string().trim().min(2).max(80), url: z.string().trim().url().max(500), events: z.array(z.string()).min(1).max(20), secret: Secret.optional() });

webhooksRouter.get('/', ah(async (req, res) => {
  const t = staffCtx(req).tenant;
  res.json({ endpoints: await listEndpoints(t.id), events: eventsFor(t) });
}));
webhooksRouter.post('/', ah(async (req, res) => { const s = staffCtx(req); res.status(201).json(await createEndpoint(s.tenant, s.user, Input.parse(req.body))); }));
webhooksRouter.patch('/:id', ah(async (req, res) => { const s = staffCtx(req); res.json(await updateEndpoint(s.tenant, s.user, req.params.id, Input.omit({ secret: true }).extend({ active: z.boolean() }).partial().parse(req.body))); }));
webhooksRouter.delete('/:id', ah(async (req, res) => { const s = staffCtx(req); await deleteEndpoint(s.tenant, s.user, req.params.id); res.json({ ok: true }); }));
webhooksRouter.post('/:id/secret', ah(async (req, res) => { const s = staffCtx(req); res.json(await rotateSecret(s.tenant, s.user, req.params.id, z.object({ secret: Secret.optional() }).parse(req.body ?? {}).secret)); }));
webhooksRouter.post('/:id/test', ah(async (req, res) => { res.json(await testEndpoint(staffCtx(req).tenant, req.params.id)); }));
webhooksRouter.get('/:id/deliveries', ah(async (req, res) => { res.json(await deliveriesFor(staffCtx(req).tenant, req.params.id)); }));
webhooksRouter.post('/deliveries/:id/resend', ah(async (req, res) => { const s = staffCtx(req); res.json(await resend(s.tenant, s.user, req.params.id)); }));
