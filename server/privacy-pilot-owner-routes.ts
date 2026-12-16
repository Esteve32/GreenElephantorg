import type { Express, Request, Response } from 'express';
import { z } from 'zod';
import { SITE_ORIGIN } from '@shared/page-metadata';
import { pilotMarketingNotice, type PilotJob, type PilotReview } from '@shared/pilot-marketing-notice';
import { checkPilotOwner, type PilotOwnerAccess } from './privacy-pilot-access';
import type { PrivacyAdminIdentity } from './privacy-admin-access';
import { PrivacyWorkflowError, type PrivacyWorkflowStore } from './privacy-workflow-store';
import type { PrivacyOperations, PrivacyEnvelope } from './privacy-workflow-operations';

type Dependencies = PilotOwnerAccess & {
  inbox(): string | undefined;
  mailEnabled(): boolean;
  mailReady?(): Promise<boolean>;
  store: Pick<PrivacyWorkflowStore, 'publicNotice' | 'publishNotice'>;
  operations: Pick<PrivacyOperations, 'pilotJobs' | 'preview' | 'approve' | 'dispatch'>;
  send(envelope: PrivacyEnvelope, key: string): Promise<{ providerId: string }>;
};
const jobInput = z.object({ id: z.string().uuid(), kind: z.enum(['confirmation', 'confirmation_receipt']) }).strict();
const sendInput = jobInput.extend({ version: z.number().int().nonnegative(), fingerprint: z.string().regex(/^[a-f0-9]{64}$/) });
const base = '/api/admin/privacy/pilot';

export function registerPilotOwnerRoutes(app: Express, deps: Dependencies) {
  async function run(req: Request, res: Response, action: (actor: PrivacyAdminIdentity, inbox: string) => Promise<unknown>) {
    res.set({ 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'X-Robots-Tag': 'noindex, nofollow' });
    try {
      const inbox = deps.inbox();
      if (!inbox) return res.status(404).end();
      const access = await checkPilotOwner(req, deps);
      if (!access.allowed) return res.status(access.status).json({ code: access.code });
      if (req.originalUrl.includes('?')) return res.status(400).end();
      if (req.method === 'POST' && (!req.is('application/json') || req.get('origin') !== SITE_ORIGIN))
        return res.status(403).json({ code: 'privacy_origin_required' });
      if (deps.inbox() !== inbox || access.expiresAt <= Date.now()) return res.status(403).end();
      const result = await action(access.actor, inbox);
      if (deps.inbox() !== inbox || access.expiresAt <= Date.now()) return res.status(403).end();
      return res.json(result);
    } catch (error) {
      if (error instanceof z.ZodError) return res.status(400).json({ code: 'privacy_invalid' });
      if (error instanceof PrivacyWorkflowError && ['conflict', 'invalid', 'not_found'].includes(error.code))
        return res.status(409).json({ code: 'pilot_changed' });
      if (error instanceof PrivacyWorkflowError && error.code === 'access_required') return res.status(403).end();
      return res.status(503).json({ code: 'privacy_unavailable' });
    }
  }
  async function active(inbox: string) {
    try {
      const n = await deps.store.publicNotice(inbox);
      if (n.version !== pilotMarketingNotice.noticeVersion || n.purpose !== pilotMarketingNotice.purpose ||
          n.english !== pilotMarketingNotice.english || n.french !== pilotMarketingNotice.french)
        throw new PrivacyWorkflowError('conflict');
      return true;
    } catch (error) {
      if (error instanceof PrivacyWorkflowError && error.code === 'unavailable') return false;
      throw error;
    }
  }
  async function review(actor: PrivacyAdminIdentity, inbox: string, input: Pick<PilotJob, 'id' | 'kind'>): Promise<PilotReview> {
    const jobs = await deps.operations.pilotJobs(actor, inbox);
    if (!jobs.some(j => j.id === input.id && j.kind === input.kind && ['pending_approval', 'approved'].includes(j.state)))
      throw new PrivacyWorkflowError('conflict');
    const draft = await deps.operations.preview(actor, input.id, inbox);
    const envelope = draft.envelope;
    if (envelope.to.length !== 1 || envelope.to[0].toLowerCase() !== inbox || envelope.cc.length ||
        /\/api\/email\/confirm-subscription\?|[?&]token=/i.test(envelope.text))
      throw new PrivacyWorkflowError('conflict');
    return { ...input, version: draft.version, fingerprint: draft.fingerprint, to: envelope.to[0], from: envelope.from,
      replyTo: envelope.replyTo, subject: envelope.subject, text: envelope.text };
  }

  app.get(base, (req, res) => run(req, res, async (actor, inbox) => ({
    active: await active(inbox), mailEnabled: deps.mailEnabled() && (await deps.mailReady?.() ?? true),
    jobs: await deps.operations.pilotJobs(actor, inbox),
  })));
  app.post(base + '/notice', (req, res) => run(req, res, async (actor, inbox) => {
    const { mutationId } = z.object({ mutationId: z.string().uuid() }).strict().parse(req.body);
    if (!await active(inbox)) await deps.store.publishNotice(actor, {
      ...pilotMarketingNotice, mutationId, reviewRef: 'Owner activated the displayed notice for the single-inbox rehearsal',
    }, inbox);
    return { active: await active(inbox) };
  }));
  app.post(base + '/review', (req, res) => run(req, res, (actor, inbox) =>
    review(actor, inbox, jobInput.parse(req.body))));
  app.post(base + '/send', (req, res) => run(req, res, async (actor, inbox) => {
    const input = sendInput.parse(req.body);
    if (!deps.mailEnabled() || (deps.mailReady && !await deps.mailReady())) throw new PrivacyWorkflowError('unavailable');
    const draft = await review(actor, inbox, { id: input.id, kind: input.kind });
    if (input.version !== draft.version || input.fingerprint !== draft.fingerprint)
      throw new PrivacyWorkflowError('conflict');
    const access = await checkPilotOwner(req, deps);
    if (!access.allowed || access.actor.id !== actor.id || deps.inbox() !== inbox || !deps.mailEnabled())
      throw new PrivacyWorkflowError('access_required');
    await deps.operations.approve(actor, input.id, { expectedVersion: input.version, fingerprint: input.fingerprint,
      reviewRef: 'Owner requested this single rehearsal message from its reviewed preview' }, inbox);
    return deps.operations.dispatch(input.id, deps.send, true, inbox);
  }));
}
