import type { Express, Request } from 'express';
import { z } from 'zod';
import { adminRoleFor } from '@shared/admin-access-policy';
import { SITE_ORIGIN } from '@shared/page-metadata';
import type { OwnerHistory } from '@shared/privacy-admin';
import { isFreshOwnerPasskeySession } from './admin-mfa-session';
import { checkPrivacyAccess, type PrivacyAdminIdentity } from './privacy-admin-access';
import type { PrivacyWithdrawalPage } from '@shared/privacy-admin';

export function registerPrivacyAdminRoutes(app: Express, deps: {
  bindings: () => string | undefined;
  owner?: () => string | undefined;
  pilotEnabled?: () => boolean;
  findAdmin: (id: string) => Promise<PrivacyAdminIdentity | undefined>;
  history?: {
    enabled(): boolean;
    read(actor: PrivacyAdminIdentity, email: string): Promise<OwnerHistory>;
  };
  readAudited: (actor: PrivacyAdminIdentity, after?: string) => Promise<Omit<PrivacyWithdrawalPage, 'accessExpiresAt'>>;
}) {
  // checkPrivacyAccess has already required the named binding and the
  // passkey middleware's per-request credential check. Google alone cannot opt in.
  function canSearch(req: Request, actor: PrivacyAdminIdentity) {
    return deps.history?.enabled() === true && isFreshOwnerPasskeySession(req.session)
      && adminRoleFor(actor.email, actor.role, deps.owner?.()) === 'super_admin';
  }

  app.post('/api/admin/privacy/consent-history', async (req, res) => {
    res.set({ 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'X-Robots-Tag': 'noindex, nofollow' });
    try {
      if (!deps.history?.enabled()) return res.status(503).json({ code: 'privacy_configuration_required' });
      const access = await checkPrivacyAccess(req.session, deps.bindings(), deps.findAdmin, Date.now(), deps.owner?.());
      if (!access.allowed) return res.status(access.status).json({ code: access.code });
      if (!canSearch(req, access.actor)) return res.status(403).json({ code: 'privacy_access_required' });
      // Same exact website as the owner passkey, independent of the public email-link setting.
      if (req.get('origin') !== SITE_ORIGIN || !req.is('application/json'))
        return res.status(403).json({ code: 'privacy_origin_required' });
      const input = z.object({ email: z.string().trim().email().max(254) }).strict().safeParse(req.body);
      if (req.originalUrl.includes('?') || !input.success)
        return res.status(400).json({ code: 'privacy_invalid' });
      const result = await deps.history.read(access.actor, input.data.email);
      const accessRemainingMs = access.expiresAt - Date.now();
      if (accessRemainingMs <= 0 || !canSearch(req, access.actor))
        return res.status(403).json({ code: 'google_sign_in_required' });
      return res.json({ result, accessRemainingMs, accessExpiresAt: new Date(access.expiresAt).toISOString() });
    } catch {
      return res.status(503).json({ code: 'privacy_unavailable' });
    }
  });

  app.get('/api/admin/privacy/withdrawals', async (req, res) => {
    res.set({ 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'X-Robots-Tag': 'noindex, nofollow' });
    try {
      const access = await checkPrivacyAccess(req.session, deps.bindings(), deps.findAdmin, Date.now(), deps.owner?.());
      if (!access.allowed) return res.status(access.status).json({ code: access.code });
      const after = req.query.after;
      if (Object.keys(req.query).some(key => key !== 'after') ||
          (after !== undefined && (typeof after !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(after))))
        return res.status(400).json({ code: 'invalid_page' });
      // No data leaves the server until the access-audit transaction commits.
      const page = await deps.readAudited(access.actor, after as string | undefined);
      const accessRemainingMs = access.expiresAt - Date.now();
      if (accessRemainingMs <= 0) return res.status(403).json({ code: 'google_sign_in_required' });
      return res.json({ ...page, ownerHistory: canSearch(req, access.actor) || undefined,
        ownerPilot: (canSearch(req, access.actor) && deps.pilotEnabled?.() === true) || undefined,
        accessRemainingMs, accessExpiresAt: new Date(access.expiresAt).toISOString() });
    } catch {
      return res.status(503).json({ code: 'privacy_unavailable' });
    }
  });
}
