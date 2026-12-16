import type { Request } from 'express';
import { adminRoleFor } from '@shared/admin-access-policy';
import { isFreshOwnerPasskeySession } from './admin-mfa-session';
import { checkPrivacyAccess, type PrivacyAccess, type PrivacyAdminIdentity } from './privacy-admin-access';

export interface PilotOwnerAccess {
  owner(): string | undefined;
  bindings(): string | undefined;
  findAdmin(id: string): Promise<PrivacyAdminIdentity | undefined>;
}

export async function checkPilotOwner(req: Request, deps: PilotOwnerAccess): Promise<PrivacyAccess> {
  const owner = deps.owner();
  const access = await checkPrivacyAccess(req.session, deps.bindings(), deps.findAdmin, Date.now(), owner);
  if (!access.allowed) return access;
  if (!isFreshOwnerPasskeySession(req.session) || adminRoleFor(access.actor.email, access.actor.role, owner) !== 'super_admin') {
    return { allowed: false, status: 403, code: 'privacy_access_required' };
  }
  return access;
}
