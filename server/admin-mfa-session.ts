import type { SessionData } from 'express-session';

export const PRIVACY_SESSION_MS = 30 * 60_000;

// The credential and owner binding must be checked on each request. Nothing
// stored in the session alone can mark a passkey session as currently valid.
const checkedPasskeySessions = new WeakSet<Partial<SessionData>>();

export function setOwnerPasskeyChecked(session: Partial<SessionData>, checked: boolean) {
  if (checked) checkedPasskeySessions.add(session);
  else checkedPasskeySessions.delete(session);
}

export function isFreshOwnerPasskeySession(session: Partial<SessionData>, now = Date.now()): boolean {
  const proof = session.adminOwnerPasskeyProof;
  return Boolean(proof && typeof proof.credentialId === 'string' && proof.credentialId.length > 0
    && proof.verifiedAt === session.adminAuthenticatedAt && Number.isFinite(proof.verifiedAt)
    && proof.verifiedAt > 0 && proof.verifiedAt <= now && now - proof.verifiedAt < PRIVACY_SESSION_MS);
}

export function hasVerifiedAdminMfa(session: Partial<SessionData> | undefined, now = Date.now()): boolean {
  if (session?.adminOwnerPasskeyProof !== undefined)
    return checkedPasskeySessions.has(session) && isFreshOwnerPasskeySession(session, now);
  return session?.adminMfaVerified === true && Number.isFinite(session.adminGoogleAuthTime)
    && session.adminGoogleAuthTime! > 0 && session.adminGoogleAuthTime! <= now + 60_000;
}
