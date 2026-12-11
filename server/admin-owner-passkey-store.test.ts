import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test, { after, before, beforeEach } from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { createOwnerPasskeyStore, type OwnerPasskeyStore } from './admin-owner-passkey-store';

const owner = { adminUserId: 'owner-fixture', googleSubject: '123456789', actorEmail: 'owner@example.test' };
const now = new Date('2026-12-11T09:30:00Z');
const enrollment = {
  ...owner,
  id: 'fixture-credential',
  publicKey: Buffer.from('synthetic public key').toString('base64url'),
  enrollmentDigest: 'a'.repeat(64),
  counter: 0,
  now,
};
const assertion = { ...owner, id: enrollment.id, expectedCounter: 0, newCounter: 1, now };
const registration = { ...owner, purpose: 'registration' as const, binding: 'fake-session-a' };
const authentication = { ...owner, purpose: 'authentication' as const, binding: 'fake-session-b' };
const expiresAt = new Date(now.getTime() + 60_000);

let client: PGlite;
let store: OwnerPasskeyStore;
const getCredential = () => store.getActiveCredential(owner.adminUserId, owner.googleSubject);

before(async () => {
  client = new PGlite();
  await client.exec(`
    CREATE TABLE admin_users (
      id varchar PRIMARY KEY, email text UNIQUE NOT NULL, google_id text UNIQUE,
      role text NOT NULL, is_active text NOT NULL
    );
    CREATE TABLE audit_logs (
      id varchar PRIMARY KEY DEFAULT gen_random_uuid(), user_email text NOT NULL,
      action_type text NOT NULL, resource text, details jsonb, ip_address text,
      created_at timestamp NOT NULL DEFAULT now()
    );
    CREATE FUNCTION fail_owner_passkey_audit() RETURNS TRIGGER LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'synthetic audit insert failure'; END; $$;
  `);
  const migration = new URL('../migrations/20261211_admin_owner_passkeys.sql', import.meta.url);
  await client.exec(await readFile(migration, 'utf8'));
  store = createOwnerPasskeyStore(drizzle(client) as unknown as Parameters<typeof createOwnerPasskeyStore>[0]);
});

beforeEach(async () => {
  await client.exec(`
    DROP TRIGGER IF EXISTS reject_owner_passkey_audit ON audit_logs;
    TRUNCATE admin_owner_passkey_challenges, admin_owner_passkeys, admin_users, audit_logs;
  `);
  await client.query(
    "INSERT INTO admin_users (id, email, google_id, role, is_active) VALUES ($1, $2, $3, 'super_admin', 'true')",
    [owner.adminUserId, owner.actorEmail, owner.googleSubject],
  );
});

after(async () => { await client?.close(); });

test('one pending challenge per owner is exact, expiring and consumed at most once', async () => {
  await store.putChallenge({ ...registration, challenge: 'registration-challenge', expiresAt });
  await store.putChallenge({ ...authentication, challenge: 'authentication-challenge', expiresAt });
  assert.equal(await store.takeChallenge({ ...registration, now }), undefined);
  assert.equal(await store.takeChallenge({ ...authentication, binding: registration.binding, now }), undefined);
  assert.equal(await store.takeChallenge({ ...authentication, purpose: registration.purpose, now }), undefined);
  assert.equal(await store.takeChallenge({ ...authentication, googleSubject: '555', now }), undefined);
  assert.equal(await store.takeChallenge({ ...authentication, now: expiresAt }), undefined);

  const reads = await Promise.all([
    store.takeChallenge({ ...authentication, now }),
    store.takeChallenge({ ...authentication, now }),
  ]);
  assert.deepEqual(reads.filter(Boolean), ['authentication-challenge']);
  assert.equal(await store.takeChallenge({ ...authentication, now }), undefined);
});

test('enrollment never replaces an active credential or reuses an invitation after revocation', async () => {
  assert.equal(await getCredential(), undefined);
  assert.equal(await store.hasUsedEnrollment(enrollment.enrollmentDigest), false);
  assert.equal(await store.registerCredential({ ...enrollment, actorEmail: 'other@example.test' }), false);
  assert.equal(await store.registerCredential(enrollment), true);
  assert.equal(await store.hasUsedEnrollment(enrollment.enrollmentDigest), true);
  assert.deepEqual(await getCredential(), {
    id: enrollment.id,
    adminUserId: owner.adminUserId,
    googleSubject: owner.googleSubject,
    publicKey: enrollment.publicKey,
    counter: 0,
  });
  const replacement = { ...enrollment, id: 'new-fixture-credential', enrollmentDigest: 'b'.repeat(64) };
  assert.equal(await store.registerCredential(replacement), false);

  // Model an independently reviewed operator revocation, with no public revoke endpoint.
  await client.query('UPDATE admin_owner_passkeys SET revoked_at = $1 WHERE id = $2', [now, enrollment.id]);
  assert.equal(await getCredential(), undefined);
  assert.equal(await store.acceptAssertion(assertion), false);
  assert.equal(await store.hasUsedEnrollment(enrollment.enrollmentDigest), true);
  assert.equal(await store.registerCredential({ ...replacement, enrollmentDigest: enrollment.enrollmentDigest }), false);
  assert.equal(await store.registerCredential({ ...replacement, id: enrollment.id }), false);
  assert.equal(await store.registerCredential(replacement), true);
  assert.equal((await getCredential())?.id, replacement.id);
});

test('assertions compare and advance the counter, allowing counterless authenticators', async () => {
  await store.registerCredential(enrollment);
  assert.equal(await store.acceptAssertion({ ...assertion, newCounter: 0 }), true);
  assert.equal(await store.acceptAssertion({ ...assertion, newCounter: -1 }), false);
  assert.equal(await store.acceptAssertion({ ...assertion, newCounter: 0x100000000 }), false);

  const advances = await Promise.all([store.acceptAssertion(assertion), store.acceptAssertion(assertion)]);
  assert.equal(advances.filter(Boolean).length, 1);
  assert.equal(await store.acceptAssertion({ ...assertion, expectedCounter: 1, newCounter: 0 }), false);
  assert.equal(await store.acceptAssertion({ ...assertion, expectedCounter: 1, newCounter: 1 }), false);
  assert.equal(await store.acceptAssertion({ ...assertion, expectedCounter: 1, newCounter: 0xffffffff }), true);
  assert.equal((await getCredential())?.counter, 0xffffffff);
});

test('the owner role, enabled state and exact Google subject are checked against the current account', async () => {
  await store.registerCredential(enrollment);
  await store.putChallenge({ ...authentication, challenge: 'owner-challenge', expiresAt });
  for (const [field, value, original] of [
    ['is_active', 'false', 'true'],
    ['role', 'admin', 'super_admin'],
    ['google_id', '123456788', owner.googleSubject],
  ]) {
    await client.query(`UPDATE admin_users SET ${field} = $1 WHERE id = $2`, [value, owner.adminUserId]);
    assert.equal(await getCredential(), undefined);
    assert.equal(await store.acceptAssertion(assertion), false);
    assert.equal(await store.takeChallenge({ ...authentication, now }), undefined);
    await assert.rejects(store.putChallenge({ ...authentication, challenge: 'owner-challenge', expiresAt }),
      /owner_passkey_owner_unavailable/);
    await client.query(`UPDATE admin_users SET ${field} = $1 WHERE id = $2`, [original, owner.adminUserId]);
  }
});

test('audit failures roll back enrollment and assertion changes', async () => {
  const rejectAudit = 'CREATE TRIGGER reject_owner_passkey_audit BEFORE INSERT ON audit_logs FOR EACH ROW EXECUTE FUNCTION fail_owner_passkey_audit()';
  await client.exec(rejectAudit);
  await assert.rejects(store.registerCredential(enrollment));
  assert.equal(await getCredential(), undefined);
  assert.equal(await store.hasUsedEnrollment(enrollment.enrollmentDigest), false);

  await client.exec('DROP TRIGGER reject_owner_passkey_audit ON audit_logs');
  assert.equal(await store.registerCredential(enrollment), true);
  await client.exec(rejectAudit);
  await assert.rejects(store.acceptAssertion(assertion));
  assert.equal((await getCredential())?.counter, 0);

  await client.exec('DROP TRIGGER reject_owner_passkey_audit ON audit_logs');
  assert.equal(await store.acceptAssertion(assertion), true);
  const { rows } = await client.query('SELECT action_type, resource, details, ip_address FROM audit_logs ORDER BY action_type');
  assert.deepEqual(rows, ['admin_owner_passkey_assertion_accepted', 'admin_owner_passkey_enrolled'].map(action => ({
    action_type: action,
    resource: '/admin',
    details: { actorId: owner.adminUserId, method: 'google_identity_site_passkey' },
    ip_address: null,
  })));
});
