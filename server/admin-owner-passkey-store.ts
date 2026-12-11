import { and, eq, exists, gt, isNull } from 'drizzle-orm';
import { adminOwnerPasskeyChallenges, adminOwnerPasskeys, adminUsers, auditLogs } from '@shared/schema';
import { normalizeAdminEmail } from '@shared/admin-access-policy';
import type { db } from './db';

type OwnerPasskeyDatabase = Pick<typeof db, 'select' | 'insert' | 'delete' | 'update' | 'transaction'>;
type OwnerBinding = { adminUserId: string; googleSubject: string };
type ChallengeBinding = OwnerBinding & { binding: string; purpose: 'registration' | 'authentication' };

function activeOwner({ adminUserId, googleSubject }: OwnerBinding) {
  return and(
    eq(adminUsers.id, adminUserId),
    eq(adminUsers.googleId, googleSubject),
    eq(adminUsers.role, 'super_admin'),
    eq(adminUsers.isActive, 'true'),
  );
}

function activeCredential({ adminUserId, googleSubject }: OwnerBinding) {
  return and(
    eq(adminOwnerPasskeys.adminUserId, adminUserId),
    eq(adminOwnerPasskeys.googleSubject, googleSubject),
    isNull(adminOwnerPasskeys.revokedAt),
  );
}

async function lockActiveOwner(database: Pick<OwnerPasskeyDatabase, 'select'>, identity: OwnerBinding) {
  const [owner] = await database.select({ email: adminUsers.email }).from(adminUsers)
    .where(activeOwner(identity)).limit(1).for('share');
  return owner;
}

function isCounter(counter: number) {
  return Number.isInteger(counter) && counter >= 0 && counter <= 0xffffffff;
}

export function createOwnerPasskeyStore(database: OwnerPasskeyDatabase) {
  return {
    async getActiveCredential(adminUserId: string, googleSubject: string) {
      const identity = { adminUserId, googleSubject };
      const [credential] = await database.select({
        id: adminOwnerPasskeys.id,
        adminUserId: adminOwnerPasskeys.adminUserId,
        googleSubject: adminOwnerPasskeys.googleSubject,
        publicKey: adminOwnerPasskeys.publicKey,
        counter: adminOwnerPasskeys.counter,
      }).from(adminOwnerPasskeys)
        .innerJoin(adminUsers, eq(adminUsers.id, adminOwnerPasskeys.adminUserId))
        .where(and(activeCredential(identity), activeOwner(identity))).limit(1);
      return credential;
    },

    async hasUsedEnrollment(enrollmentDigest: string) {
      const [credential] = await database.select({ id: adminOwnerPasskeys.id }).from(adminOwnerPasskeys)
        .where(eq(adminOwnerPasskeys.enrollmentDigest, enrollmentDigest)).limit(1);
      return Boolean(credential);
    },

    async putChallenge(input: ChallengeBinding & { challenge: string; expiresAt: Date }) {
      const { adminUserId, googleSubject, binding, purpose, challenge, expiresAt } = input;
      await database.transaction(async tx => {
        if (!(await lockActiveOwner(tx, input))) throw Error('owner_passkey_owner_unavailable');
        await tx.insert(adminOwnerPasskeyChallenges)
          .values({ adminUserId, googleSubject, binding, purpose, challenge, expiresAt })
          .onConflictDoUpdate({
            target: adminOwnerPasskeyChallenges.adminUserId,
            set: { googleSubject, binding, purpose, challenge, expiresAt },
          });
      });
    },

    async takeChallenge(input: ChallengeBinding & { now: Date }) {
      const active = database.select({ id: adminUsers.id }).from(adminUsers).where(activeOwner(input));
      const [claimed] = await database.delete(adminOwnerPasskeyChallenges).where(and(
        eq(adminOwnerPasskeyChallenges.adminUserId, input.adminUserId),
        eq(adminOwnerPasskeyChallenges.googleSubject, input.googleSubject),
        eq(adminOwnerPasskeyChallenges.binding, input.binding),
        eq(adminOwnerPasskeyChallenges.purpose, input.purpose),
        gt(adminOwnerPasskeyChallenges.expiresAt, input.now),
        exists(active),
      )).returning({ challenge: adminOwnerPasskeyChallenges.challenge });
      return claimed?.challenge;
    },

    async registerCredential(input: OwnerBinding & {
      id: string; publicKey: string; counter: number; enrollmentDigest: string; actorEmail: string; now: Date;
    }) {
      if (!isCounter(input.counter)) return false;
      return database.transaction(async tx => {
        const owner = await lockActiveOwner(tx, input);
        const actorEmail = normalizeAdminEmail(input.actorEmail);
        if (!owner || !actorEmail || normalizeAdminEmail(owner.email) !== actorEmail) return false;

        const [registered] = await tx.insert(adminOwnerPasskeys).values({
          id: input.id,
          adminUserId: input.adminUserId,
          googleSubject: input.googleSubject,
          publicKey: input.publicKey,
          counter: input.counter,
          enrollmentDigest: input.enrollmentDigest,
          enrolledAt: input.now,
        }).onConflictDoNothing().returning({ id: adminOwnerPasskeys.id });
        if (!registered) return false;

        await tx.insert(auditLogs).values({
          userEmail: owner.email,
          actionType: 'admin_owner_passkey_enrolled',
          resource: '/admin',
          details: { actorId: input.adminUserId, method: 'google_identity_site_passkey' },
          ipAddress: null,
          createdAt: input.now,
        });
        return true;
      });
    },

    async acceptAssertion(input: OwnerBinding & {
      id: string; expectedCounter: number; newCounter: number; actorEmail: string; now: Date;
    }) {
      const { expectedCounter, newCounter } = input;
      if (!isCounter(expectedCounter) || !isCounter(newCounter)) return false;
      // Some authenticators always return zero. Single-use challenges protect that case.
      if (newCounter <= expectedCounter && (expectedCounter !== 0 || newCounter !== 0)) return false;

      return database.transaction(async tx => {
        const owner = await lockActiveOwner(tx, input);
        const actorEmail = normalizeAdminEmail(input.actorEmail);
        if (!owner || !actorEmail || normalizeAdminEmail(owner.email) !== actorEmail) return false;

        const [accepted] = await tx.update(adminOwnerPasskeys).set({ counter: newCounter }).where(and(
          activeCredential(input),
          eq(adminOwnerPasskeys.id, input.id),
          eq(adminOwnerPasskeys.counter, expectedCounter),
        )).returning({ id: adminOwnerPasskeys.id });
        if (!accepted) return false;

        await tx.insert(auditLogs).values({
          userEmail: owner.email,
          actionType: 'admin_owner_passkey_assertion_accepted',
          resource: '/admin',
          details: { actorId: input.adminUserId, method: 'google_identity_site_passkey' },
          ipAddress: null,
          createdAt: input.now,
        });
        return true;
      });
    },
  };
}

export type OwnerPasskeyStore = ReturnType<typeof createOwnerPasskeyStore>;
