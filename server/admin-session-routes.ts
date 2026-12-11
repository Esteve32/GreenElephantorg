import type { Express } from 'express';
import { currentNamedAdmin, createCurrentAdminGuard, isRecentNamedOwner, type CurrentAdminDependencies } from './admin-current-access';

export function registerAdminSessionRoutes(app: Express, deps: CurrentAdminDependencies & {
  auditLogout?: (email: string) => Promise<void>;
}) {
  // Retired endpoints intentionally ignore credentials and never create accounts or sessions.
  for (const path of ['/api/admin/login', '/api/admin/change-password']) {
    app.post(path, (_req, res) => {
      res.set('Cache-Control', 'no-store');
      res.status(410).json({ message: 'Admin password access has been removed. Sign in with your approved Google account.' });
    });
  }

  app.post('/api/admin/logout', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const session = req.session;
    const email = session?.adminEmail;
    if (session) {
      // Preserve the separate customer session and cancel any admin sign-in in progress.
      delete session.isAdmin;
      delete session.adminUserId;
      delete session.adminEmail;
      delete session.adminRole;
      delete session.adminGoogleSubject;
      delete session.adminAuthenticatedAt;
      delete session.adminMfaVerified;
      delete session.adminGoogleAuthTime;
      delete session.adminOwnerPasskeyPending;
      delete session.adminOwnerPasskeyProof;
      delete session.adminOAuthState;
      delete session.adminOAuthNonce;
      delete session.adminOAuthStartedAt;
      delete session.adminOAuthVerifier;
      delete session.adminOAuthOwnerPasskey;
      try {
        await new Promise<void>((resolve, reject) => session.save(error => error ? reject(error) : resolve()));
      } catch {
        return res.status(503).json({ message: 'Administrator sign-out could not be saved. Try again.' });
      }
    }
    if (email) void deps.auditLogout?.(email);
    return res.json({ message: 'Logged out successfully' });
  });

  // Minimal teaching-view gate: no profile, team list or operational records returned.
  app.get('/api/admin/training/access', createCurrentAdminGuard(deps), (_req, res) => {
    res.json({ isAuthenticated: true });
  });

  app.get('/api/admin/check', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    try {
      const access = await currentNamedAdmin(req.session, deps);
      if (!access.allowed) return res.json({ isAuthenticated: false, role: null, canManageTeam: false });
      const { actor, role } = access;
      req.session.adminRole = role;
      req.session.adminEmail = actor.email;
      res.json({ isAuthenticated: true, role,
        canManageTeam: isRecentNamedOwner(req.session, actor, deps.owner()),
        user: { id: actor.id, email: actor.email, name: 'name' in actor ? actor.name : null,
          avatarUrl: 'avatarUrl' in actor ? actor.avatarUrl : null, role } });
    } catch {
      res.status(503).json({ message: 'Administrator access could not be checked.' });
    }
  });
}
