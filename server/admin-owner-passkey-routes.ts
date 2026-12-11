import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { Express, Request, RequestHandler, Response } from 'express';
import type { SessionData } from 'express-session';
import {
  generateAuthenticationOptions, generateRegistrationOptions,
  verifyAuthenticationResponse, verifyRegistrationResponse,
  type AuthenticationResponseJSON, type RegistrationResponseJSON,
} from '@simplewebauthn/server';
import { adminRoleFor, normalizeAdminEmail } from '@shared/admin-access-policy';
import { SITE_ORIGIN } from '@shared/page-metadata';
import { isFreshOwnerPasskeySession, setOwnerPasskeyChecked } from './admin-mfa-session';
import type { OwnerPasskeyStore } from './admin-owner-passkey-store';
import type { PrivacyAdminIdentity } from './privacy-admin-access';

const apiPath = '/api/admin/auth/owner-passkey';
const rpID = new URL(SITE_ORIGIN).hostname;
const pendingMs = 5 * 60_000;
const challengeMs = 2 * 60_000;
const verification = { expectedOrigin: SITE_ORIGIN, expectedRPID: rpID, requireUserVerification: true };
const secureHeaders = { 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' };

type PendingOwner = NonNullable<SessionData['adminOwnerPasskeyPending']>;
type Purpose = 'registration' | 'authentication';
type OwnerIdentity = { id: string; email: string };
type Options = {
  store: OwnerPasskeyStore;
  enabled: () => boolean;
  owner: () => string | undefined;
  enrollmentSha256: () => string | undefined;
  findAdminById: (id: string) => Promise<PrivacyAdminIdentity | undefined>;
  findAdminBySubject: (subject: string) => Promise<PrivacyAdminIdentity | undefined>;
};

export interface OwnerPasskeyGoogleAccess {
  isAvailable: (req: Request) => boolean;
  begin: (req: Request, identity: OwnerIdentity) => Promise<boolean>;
}

function regenerate(req: Request) {
  return new Promise<void>((resolve, reject) => req.session.regenerate(error => error ? reject(error) : resolve()));
}

function save(req: Request) {
  return new Promise<void>((resolve, reject) => req.session.save(error => error ? reject(error) : resolve()));
}

function ceremonyBinding(req: Request, pending: PendingOwner, purpose: Purpose) {
  const binding = createHash('sha256').update(req.sessionID).update(':').update(pending.nonce).digest('hex');
  return { adminUserId: pending.adminUserId, googleSubject: pending.googleSubject, binding, purpose };
}

function enrollmentDigest(candidate: unknown, configured: string | undefined) {
  if (typeof candidate !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(candidate)
      || !configured || !/^[a-f0-9]{64}$/.test(configured)) return;
  const digest = createHash('sha256').update(candidate).digest();
  if (timingSafeEqual(digest, Buffer.from(configured, 'hex'))) return configured;
}

export function registerOwnerPasskeyRoutes(app: Express, deps: Options): OwnerPasskeyGoogleAccess {
  function isAvailable(req: Request) {
    const host = req.get('host')?.toLowerCase();
    return deps.enabled() && req.secure && (host === rpID || host === `${rpID}:443`);
  }

  function isActiveOwner(actor: PrivacyAdminIdentity | undefined, identity: OwnerIdentity): actor is PrivacyAdminIdentity {
    return Boolean(actor && actor.isActive === 'true' && actor.googleId === identity.id
      && normalizeAdminEmail(actor.email) === identity.email
      && adminRoleFor(actor.email, actor.role, deps.owner()) === 'super_admin');
  }

  async function currentOwner(id: string, subject: string, email: string) {
    const actor = await deps.findAdminById(id);
    if (actor?.id === id && isActiveOwner(actor, { id: subject, email })) return actor;
  }

  async function pendingOwner(req: Request) {
    const pending = req.session?.adminOwnerPasskeyPending;
    if (!pending || req.session.isAdmin || pending.expiresAt <= Date.now()) return;
    const actor = await currentOwner(pending.adminUserId, pending.googleSubject, pending.email);
    if (actor && pending.expiresAt > Date.now()) return pending;
  }

  app.use(async (req, res, next) => {
    const session = req.session;
    if (session?.adminOwnerPasskeyProof === undefined) return next();
    setOwnerPasskeyChecked(session, false);
    try {
      if (isAvailable(req) && isFreshOwnerPasskeySession(session) && session.isAdmin === true
          && session.adminUserId && session.adminGoogleSubject && session.adminEmail) {
        const owner = await currentOwner(session.adminUserId, session.adminGoogleSubject, normalizeAdminEmail(session.adminEmail) || '');
        const credential = owner && await deps.store.getActiveCredential(session.adminUserId, session.adminGoogleSubject);
        if (credential && credential.id === session.adminOwnerPasskeyProof.credentialId && isFreshOwnerPasskeySession(session)) {
          setOwnerPasskeyChecked(session, true);
          return next();
        }
      }
      // Remove invalid or revoked access before any older handler can read it.
      await regenerate(req);
      res.clearCookie('connect.sid');
      return next();
    } catch {
      return res.set(secureHeaders).status(503).json({ message: 'Owner access could not be checked. Try again.' });
    }
  });

  app.get(`${apiPath}/status`, async (req, res) => {
    res.set(secureHeaders);
    if (!isAvailable(req)) return res.json({ state: 'disabled' });
    try {
      const owner = await pendingOwner(req);
      if (!owner) return res.json({ state: 'google_required' });
      const credential = await deps.store.getActiveCredential(owner.adminUserId, owner.googleSubject);
      return res.json({ state: credential ? 'authenticate' : 'enroll' });
    } catch {
      return res.status(503).json({ message: 'Owner passkey sign-in is unavailable.' });
    }
  });

  const refused = (res: Response) => res.status(400).json({ message: 'The passkey step could not finish.' });
  const post = (handler: (req: Request, res: Response, owner: PendingOwner) => Promise<unknown>): RequestHandler =>
    async (req, res) => {
      res.set(secureHeaders);
      if (!isAvailable(req)) return res.status(404).json({ message: 'Owner passkey sign-in is off.' });
      if (req.get('origin') !== SITE_ORIGIN || !req.is('application/json') || !req.body || Array.isArray(req.body))
        return refused(res);
      try {
        const owner = await pendingOwner(req);
        if (!owner) return res.status(401).json({ message: 'Start owner sign-in again with Google.' });
        return await handler(req, res, owner);
      } catch {
        // Never reflect or log a setup code, browser response or provider error.
        return res.status(503).json({ message: 'Owner passkey sign-in is unavailable.' });
      }
    };

  app.post(`${apiPath}/register/options`, post(async (req, res, owner) => {
    const digest = enrollmentDigest(req.body.enrollmentCode, deps.enrollmentSha256());
    if (!digest || await deps.store.hasUsedEnrollment(digest)
        || await deps.store.getActiveCredential(owner.adminUserId, owner.googleSubject)) return refused(res);
    const options = await generateRegistrationOptions({
      rpName: 'Green Elephant', rpID, userName: owner.email,
      userID: new Uint8Array(createHash('sha256').update(`green-elephant-owner:${owner.adminUserId}`).digest()),
      timeout: challengeMs, attestationType: 'none',
      authenticatorSelection: { residentKey: 'preferred', userVerification: 'required' },
    });
    await deps.store.putChallenge({
      ...ceremonyBinding(req, owner, 'registration'), challenge: options.challenge,
      expiresAt: new Date(Math.min(Date.now() + challengeMs, owner.expiresAt)),
    });
    return res.json(options);
  }));

  app.post(`${apiPath}/register/finish`, post(async (req, res, owner) => {
    const digest = enrollmentDigest(req.body.enrollmentCode, deps.enrollmentSha256());
    if (!digest || await deps.store.hasUsedEnrollment(digest)) return refused(res);
    const challenge = await deps.store.takeChallenge({ ...ceremonyBinding(req, owner, 'registration'), now: new Date() });
    if (!challenge) return refused(res);
    const response: RegistrationResponseJSON = req.body.response;
    const result = await verifyRegistrationResponse({ ...verification, response, expectedChallenge: challenge }).catch(() => undefined);
    if (!result?.verified || !result.registrationInfo.userVerified || owner.expiresAt <= Date.now()) return refused(res);
    const { id, publicKey, counter } = result.registrationInfo.credential;
    const registered = await deps.store.registerCredential({
      adminUserId: owner.adminUserId, googleSubject: owner.googleSubject, actorEmail: owner.email,
      id, publicKey: Buffer.from(publicKey).toString('base64url'), counter, enrollmentDigest: digest, now: new Date(),
    });
    return registered ? res.json({ state: 'authenticate' }) : refused(res);
  }));

  app.post(`${apiPath}/authenticate/options`, post(async (req, res, owner) => {
    const credential = await deps.store.getActiveCredential(owner.adminUserId, owner.googleSubject);
    if (!credential) return refused(res);
    const options = await generateAuthenticationOptions({
      rpID, allowCredentials: [{ id: credential.id }], userVerification: 'required', timeout: challengeMs,
    });
    await deps.store.putChallenge({
      ...ceremonyBinding(req, owner, 'authentication'), challenge: options.challenge,
      expiresAt: new Date(Math.min(Date.now() + challengeMs, owner.expiresAt)),
    });
    return res.json(options);
  }));

  app.post(`${apiPath}/authenticate/finish`, post(async (req, res, owner) => {
    const credential = await deps.store.getActiveCredential(owner.adminUserId, owner.googleSubject);
    if (!credential) return refused(res);
    const challenge = await deps.store.takeChallenge({ ...ceremonyBinding(req, owner, 'authentication'), now: new Date() });
    if (!challenge) return refused(res);
    const response: AuthenticationResponseJSON = req.body.response;
    const result = await verifyAuthenticationResponse({
      ...verification, response, expectedChallenge: challenge,
      credential: { id: credential.id, publicKey: new Uint8Array(Buffer.from(credential.publicKey, 'base64url')), counter: credential.counter },
    }).catch(() => undefined);
    if (!result?.verified || !result.authenticationInfo.userVerified || result.authenticationInfo.credentialID !== credential.id
        || owner.expiresAt <= Date.now()) return refused(res);
    const verifiedAt = Date.now();
    const accepted = await deps.store.acceptAssertion({
      id: credential.id, adminUserId: owner.adminUserId, googleSubject: owner.googleSubject, actorEmail: owner.email,
      expectedCounter: credential.counter, newCounter: result.authenticationInfo.newCounter, now: new Date(verifiedAt),
    });
    if (!accepted) return refused(res);
    try {
      await regenerate(req);
      Object.assign(req.session, {
        isAdmin: true, adminUserId: owner.adminUserId, adminGoogleSubject: owner.googleSubject,
        adminEmail: owner.email, adminRole: 'super_admin', adminAuthenticatedAt: verifiedAt,
        adminOwnerPasskeyProof: { credentialId: credential.id, verifiedAt },
      });
      await save(req);
    } catch {
      if (req.session) await new Promise<void>(resolve => req.session.destroy(() => resolve()));
      res.clearCookie('connect.sid');
      return res.status(503).json({ message: 'Owner sign-in could not be saved. Start again with Google.' });
    }
    return res.json({ ok: true });
  }));

  return {
    isAvailable,
    async begin(req, identity) {
      if (!isAvailable(req)) return false;
      const actor = await deps.findAdminBySubject(identity.id);
      if (!isActiveOwner(actor, identity)) return false;
      await regenerate(req);
      req.session.adminOwnerPasskeyPending = {
        adminUserId: actor.id, googleSubject: identity.id, email: identity.email,
        expiresAt: Date.now() + pendingMs, nonce: randomBytes(32).toString('hex'),
      };
      await save(req);
      return true;
    },
  };
}
