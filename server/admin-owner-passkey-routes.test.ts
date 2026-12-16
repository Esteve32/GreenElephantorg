import { registerPrivacyAdminRoutes } from './privacy-admin-routes';
import { registerPrivacyWorkflowRoutes, registerPublicConsentRoutes } from './privacy-workflow-routes';
import { privacyMode } from './privacy-mode';
let searchOn = true, searchReads = 0, auditFailed = false;
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { request, type IncomingHttpHeaders, type Server } from 'node:http';
import test, { after, before, beforeEach } from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import type { AuthenticationResponseJSON, RegistrationResponseJSON } from '@simplewebauthn/server';
import { COSEALG, cose, isoCBOR } from '@simplewebauthn/server/helpers';
import { drizzle } from 'drizzle-orm/pglite';
import express from 'express';
import session, { type SessionData } from 'express-session';
import { SITE_ORIGIN } from '@shared/page-metadata';
import { registerAdminGoogleRoutes } from './admin-google-routes';
import { registerOwnerPasskeyRoutes } from './admin-owner-passkey-routes';
import { createOwnerPasskeyStore } from './admin-owner-passkey-store';
import { registerAdminSessionRoutes } from './admin-session-routes';
import { registerRopaRoutes } from './ropa-routes';

const rpID = new URL(SITE_ORIGIN).hostname;
const owner = { id: 'fixture-owner', email: 'owner@example.invalid', googleId: '12345', role: 'super_admin', isActive: 'true' };
const delegate = { id: 'fixture-delegate', email: 'delegate@greenelephant.org', googleId: '67890', role: 'admin', isActive: 'true' };
const setupCode = randomBytes(32).toString('base64url');
const sha = (value: string | Buffer) => createHash('sha256').update(value).digest();
const enrollmentSha = sha(setupCode).toString('hex');
const api = '/api/admin/auth/owner-passkey';
const privacyApi = '/api/admin/privacy/activities';

// Use a disposable software key. The server verifies both ceremonies with the
// production WebAuthn library. Neither Google nor a real authenticator is called.
const keys = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
const jwk = keys.publicKey.export({ format: 'jwk' });
const credentialId = randomBytes(32);
const id = credentialId.toString('base64url');
const coseKey = isoCBOR.encode(new Map<number, number | Uint8Array>([
  [cose.COSEKEYS.kty, cose.COSEKTY.EC2], [cose.COSEKEYS.alg, COSEALG.ES256],
  [cose.COSEKEYS.crv, cose.COSECRV.P256],
  [cose.COSEKEYS.x, Buffer.from(jwk.x!, 'base64url')], [cose.COSEKEYS.y, Buffer.from(jwk.y!, 'base64url')],
]));
const clientData = (type: 'webauthn.create' | 'webauthn.get', challenge: string, origin: string) =>
  Buffer.from(JSON.stringify({ type, challenge, origin, crossOrigin: false }));
function authData(flags: number, counter: number, rp = rpID) {
  const suffix = Buffer.alloc(5);
  suffix[0] = flags;
  suffix.writeUInt32BE(counter, 1);
  return Buffer.concat([sha(rp), suffix]);
}
function registration(challenge: string, verified = true): RegistrationResponseJSON {
  const idSize = Buffer.alloc(2);
  idSize.writeUInt16BE(credentialId.length);
  const data = Buffer.concat([authData(verified ? 0x45 : 0x41, 0), Buffer.alloc(16), idSize, credentialId, coseKey]);
  const attestation = isoCBOR.encode(new Map<string, unknown>([['fmt', 'none'], ['attStmt', new Map()], ['authData', data]]));
  return {
    id, rawId: id, type: 'public-key', clientExtensionResults: {},
    response: {
      clientDataJSON: clientData('webauthn.create', challenge, SITE_ORIGIN).toString('base64url'),
      attestationObject: Buffer.from(attestation).toString('base64url'),
    },
  };
}
function assertion(challenge: string, counter: number, { verified = true, origin = SITE_ORIGIN, rp = rpID } = {}): AuthenticationResponseJSON {
  const client = clientData('webauthn.get', challenge, origin);
  const data = authData(verified ? 0x05 : 0x01, counter, rp);
  return {
    id, rawId: id, type: 'public-key', clientExtensionResults: {},
    response: {
      clientDataJSON: client.toString('base64url'),
      authenticatorData: data.toString('base64url'),
      signature: sign('sha256', Buffer.concat([data, sha(client)]), keys.privateKey).toString('base64url'),
    },
  };
}

let server: Server, port: number, database: PGlite;
let enabled = true, actor = owner, googleIdentity = owner, bindings: string | undefined;
let providerCalls = 0;
const sessions = new session.MemoryStore();

before(async () => {
  database = new PGlite();
  await database.exec(`
    CREATE TABLE admin_users (
      id varchar PRIMARY KEY, email text UNIQUE NOT NULL, google_id text UNIQUE,
      role text NOT NULL, is_active text NOT NULL
    );
    CREATE TABLE audit_logs (
      id varchar PRIMARY KEY DEFAULT gen_random_uuid(), user_email text NOT NULL,
      action_type text NOT NULL, resource text, details jsonb, ip_address text,
      created_at timestamp NOT NULL DEFAULT now()
    );
  `);
  await database.exec(await readFile(new URL('../migrations/20261211_admin_owner_passkeys.sql', import.meta.url), 'utf8'));
  const passkeys = createOwnerPasskeyStore(drizzle(database) as unknown as Parameters<typeof createOwnerPasskeyStore>[0]);
  const app = express();
  app.set('trust proxy', 1);
  app.use(session({ secret: 'fixture-only-not-runtime', store: sessions, resave: false, saveUninitialized: false }));
  app.use(express.json({ limit: '32kb' }));
  const current = {
    owner: () => owner.email,
    findAdmin: async (id: string) => actor.id === id ? actor : undefined,
  };
  const access = registerOwnerPasskeyRoutes(app, {
    ...current, findAdminById: current.findAdmin, findAdminBySubject: async subject => actor.googleId === subject ? actor : undefined,
    store: passkeys, enabled: () => enabled, enrollmentSha256: () => enrollmentSha,
  });
  registerAdminGoogleRoutes(app, {
    config: () => ({ clientId: 'fixture-client', clientSecret: 'fixture-secret', owner: owner.email }),
    baseUrl: () => SITE_ORIGIN, ownerPasskey: access,
    storage: {
      // The owner ceremony may not create/update an admin or link a portal identity.
      getAdminUserByGoogleId: async () => { throw Error('unexpected ordinary admin route'); },
      getAdminUserByEmail: async () => { throw Error('unexpected email lookup'); },
      updateAdminUser: async () => { throw Error('unexpected account write'); },
      getClientUserByEmail: async () => { throw Error('unexpected portal lookup'); },
      createClientUser: async () => { throw Error('unexpected portal write'); },
      linkClientUserToGoogle: async () => { throw Error('unexpected portal link'); },
    },
    audit: async () => { throw Error('unexpected ordinary login audit'); },
    fetch: async () => {
      providerCalls++;
      return Response.json({ id_token: 'fixture-google-token' });
    },
    verifyIdentity: async () => ({ id: googleIdentity.googleId, email: googleIdentity.email, name: undefined, picture: undefined }),
  });
  registerAdminSessionRoutes(app, current);
  registerPrivacyAdminRoutes(app, {
    ...current, bindings: () => bindings,
    readAudited: async () => ({ events: [], nextCursor: null }),
    history: {
      enabled: () => searchOn,
      read: async (who, email) => {
        searchReads++;
        assert.equal(who.id, owner.id);
        assert.equal(email, 'test@example.invalid');
        if (auditFailed) throw Error('private database details');
        return { match: 'none' };
      },
    },
  });
  const off = { ...current, store: {} as never, bindings: () => bindings, enabled: () =>
    privacyMode({ ADMIN_OWNER_PASSKEY_ENABLED: 'true', PRIVACY_OWNER_HISTORY_ENABLED: 'true' }) === 'workflows', siteUrl: () => SITE_ORIGIN };
  registerPrivacyWorkflowRoutes(app, off);
  registerPublicConsentRoutes(app, off);
  registerRopaRoutes(app, {
    ...current, bindings: () => bindings, siteUrl: () => SITE_ORIGIN,
    store: {
      list: async who => { assert.equal(who.id, owner.id); return { activities: [], nextCursor: null }; },
      detail: async () => { throw Error('unexpected detail read'); },
      save: async () => { throw Error('unexpected activity write'); },
    },
  });
  server = await new Promise<Server>((resolve, reject) => {
    const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
    listener.once('error', reject);
  });
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  port = address.port;
});

beforeEach(async () => {
  enabled = true;
  searchOn = true; searchReads = 0; auditFailed = false;
  actor = owner;
  googleIdentity = owner;
  bindings = JSON.stringify({ [owner.id]: owner.googleId });
  providerCalls = 0;
  await new Promise<void>(resolve => sessions.clear(() => resolve()));
  await database.exec('TRUNCATE admin_owner_passkey_challenges, admin_owner_passkeys, admin_users, audit_logs');
  await database.query('INSERT INTO admin_users VALUES ($1, $2, $3, $4, $5)', [owner.id, owner.email, owner.googleId, owner.role, owner.isActive]);
});

after(async () => {
  if (server) await new Promise<void>(resolve => server.close(() => resolve()));
  await database?.close();
});

type Reply = { status: number; headers: IncomingHttpHeaders; cookie: string; body: string };
function send(path: string, cookie = '', data?: object, headers: Record<string, string> = {}): Promise<Reply> {
  const body = data === undefined ? undefined : JSON.stringify(data);
  return new Promise((resolve, reject) => {
    const req = request({
      hostname: '127.0.0.1', port, path, method: body === undefined ? 'GET' : 'POST',
      headers: {
        Host: rpID, 'X-Forwarded-Proto': 'https', Cookie: cookie,
        ...(body === undefined ? {} : { Origin: SITE_ORIGIN, 'Content-Type': 'application/json' }),
        ...headers,
      },
    }, res => {
      res.setEncoding('utf8');
      let raw = '';
      res.on('data', chunk => raw += chunk);
      res.on('end', () => resolve({ status: res.statusCode!, headers: res.headers,
        cookie: res.headers['set-cookie']?.[0]?.split(';')[0] || '', body: raw }));
      res.on('error', reject);
    });
    req.on('error', reject);
    req.end(body);
  });
}

const post = (step: string, cookie: string, data: object) => send(`${api}/${step}`, cookie, data);
const status = async (cookie = '') => JSON.parse((await send(api + '/status', cookie)).body).state;
const privacy = (cookie: string) => send(privacyApi, cookie);
const storedSessions = () => new Promise<Record<string, SessionData>>((resolve, reject) => {
  sessions.all((err, values) => err ? reject(err) : resolve(values as Record<string, SessionData>));
});

async function startGoogle() {
  const start = await send('/api/admin/auth/google/owner-passkey');
  const location = new URL(start.headers.location!);
  assert.equal(location.hostname, 'accounts.google.com');
  assert.equal(location.searchParams.has('claims'), false);
  assert.equal(location.searchParams.get('code_challenge_method'), 'S256');
  const path = '/api/admin/auth/google/callback?code=fixture&state=' + location.searchParams.get('state');
  return { start, path };
}
async function googleStep() {
  const { start, path } = await startGoogle();
  const reply = await send(path, start.cookie);
  assert.equal(reply.headers.location, '/admin/owner-passkey');
  assert.ok(reply.cookie && reply.cookie !== start.cookie);
  return reply.cookie;
}
async function challengeFor(step: string, cookie: string, body: object) {
  const reply = await post(step, cookie, body);
  assert.equal(reply.status, 200, reply.body);
  assert.equal(reply.headers['cache-control'], 'no-store');
  const options = JSON.parse(reply.body);
  assert.equal(options.userVerification ?? options.authenticatorSelection.userVerification, 'required');
  return options.challenge as string;
}
async function enroll(cookie: string) {
  const challenge = await challengeFor('register/options', cookie, { enrollmentCode: setupCode });
  const reply = await post('register/finish', cookie, { enrollmentCode: setupCode, response: registration(challenge) });
  assert.equal(reply.status, 200, reply.body);
}
async function authenticate(cookie: string, counter = 1) {
  const challenge = await challengeFor('authenticate/options', cookie, {});
  const reply = await post('authenticate/finish', cookie, { response: assertion(challenge, counter) });
  assert.equal(reply.status, 200, reply.body);
  assert.deepEqual(JSON.parse(reply.body), { ok: true });
  assert.ok(reply.cookie && reply.cookie !== cookie);
  return reply.cookie;
}

test('only the exact enabled HTTPS website and pre-bound active owner can start the passkey step', async () => {
  enabled = false;
  assert.equal(await status(), 'disabled');
  assert.equal((await send('/api/admin/auth/google/owner-passkey')).headers.location, '/admin/owner-passkey');
  assert.equal((await post('register/options', '', {})).status, 404);
  enabled = true;
  assert.equal(await status(), 'google_required');
  for (const headers of [{ Host: 'www.greenelephant.org' }, { 'X-Forwarded-Proto': 'http' }]) {
    const start = await send('/api/admin/auth/google/owner-passkey', '', undefined, headers as Record<string, string>);
    assert.equal(start.headers.location, '/admin/owner-passkey');
  }
  const state = await startGoogle();
  assert.match((await send(state.path + 'x', state.start.cookie)).headers.location!, /state_mismatch$/);
  assert.equal(providerCalls, 0);
  for (const [stored, identity] of [[delegate, delegate], [{ ...owner, googleId: '' }, owner],
    [owner, { ...owner, googleId: '99999' }], [{ ...owner, isActive: 'false' }, owner]]) {
    actor = stored;
    googleIdentity = identity;
    const { start, path } = await startGoogle();
    assert.match((await send(path, start.cookie)).headers.location!, /not_authorized$/);
    assert.equal((await privacy(start.cookie)).status, 401);
  }
});

test('Google alone and enrolment alone cannot open RoPA. Verified assertion rotates the session and grants bound access', async () => {
  const cookie = await googleStep();
  assert.equal(await status(cookie), 'enroll');
  assert.equal((await privacy(cookie)).status, 401);
  assert.equal((await post('register/options', cookie, { enrollmentCode: 'wrong' })).status, 400);
  assert.equal((await send(api + '/register/options', cookie, { enrollmentCode: setupCode }, { Origin: 'https://other.invalid' })).status, 400);
  const challenge = await challengeFor('register/options', cookie, { enrollmentCode: setupCode });
  assert.equal((await post('register/finish', cookie, { enrollmentCode: setupCode, response: registration(challenge, false) })).status, 400);
  assert.equal((await post('register/finish', cookie, { enrollmentCode: setupCode, response: registration(challenge) })).status, 400);
  await enroll(cookie);
  assert.equal(await status(cookie), 'authenticate');
  assert.equal((await privacy(cookie)).status, 401);
  assert.equal((await post('register/options', cookie, { enrollmentCode: setupCode })).status, 400);
  const admin = await authenticate(cookie);
  assert.equal((await privacy(cookie)).status, 401);
  const view = await privacy(admin);
  assert.equal(view.status, 200);
  assert.equal(view.headers['cache-control'], 'no-store');
  assert.deepEqual(JSON.parse(view.body).activities, []);
  const check = JSON.parse((await send('/api/admin/check', admin)).body);
  assert.equal(check.canManageTeam, true);
  const signedIn = Object.values(await storedSessions()).find(value => value.isAdmin)!;
  assert.equal(signedIn.adminMfaVerified, undefined);
  assert.equal(signedIn.adminGoogleAuthTime, undefined);
  assert.equal(signedIn.adminOwnerPasskeyPending, undefined);
  assert.ok(signedIn.adminOwnerPasskeyProof);
  const audits = await database.query<{ action_type: string; details: object }>('SELECT action_type, details FROM audit_logs ORDER BY created_at');
  assert.deepEqual(audits.rows.map(entry => entry.action_type), ['admin_owner_passkey_enrolled', 'admin_owner_passkey_assertion_accepted']);
  for (const entry of audits.rows) assert.deepEqual(entry.details, { actorId: owner.id, method: 'google_identity_site_passkey' });
  bindings = undefined;
  assert.equal((await privacy(admin)).status, 403);
});

test('assertions require the active browser challenge, exact origin, RP and user verification', async () => {
  const cookie = await googleStep();
  await enroll(cookie);
  const otherCookie = await googleStep();
  const challenge = await challengeFor('authenticate/options', cookie, {});
  const valid = { response: assertion(challenge, 1) };
  assert.equal((await post('authenticate/finish', otherCookie, valid)).status, 400);
  assert.equal((await post('authenticate/finish', cookie, { response: assertion(challenge, 1, { verified: false }) })).status, 400);
  assert.equal((await post('authenticate/finish', cookie, valid)).status, 400);
  for (const invalid of [{ origin: 'https://www.greenelephant.org' }, { rp: 'different.invalid' }]) {
    const fresh = await challengeFor('authenticate/options', cookie, {});
    assert.equal((await post('authenticate/finish', cookie, { response: assertion(fresh, 1, invalid) })).status, 400);
  }
  const expired = await challengeFor('authenticate/options', cookie, {});
  await database.exec("UPDATE admin_owner_passkey_challenges SET expires_at = now() - interval '1 minute'");
  assert.equal((await post('authenticate/finish', cookie, { response: assertion(expired, 1) })).status, 400);
  await authenticate(cookie);
});

test('revocation, expiry and feature disable make existing passkey access stop', async () => {
  let cookie = await googleStep();
  await enroll(cookie);
  let admin = await authenticate(cookie);
  const active = Object.entries(await storedSessions()).find(([, value]) => value.isAdmin)!;
  const [sid, value] = active;
  value.adminAuthenticatedAt = Date.now() - 31 * 60_000;
  value.adminOwnerPasskeyProof!.verifiedAt = value.adminAuthenticatedAt;
  await new Promise<void>(resolve => sessions.set(sid, value, () => resolve()));
  assert.equal((await privacy(admin)).status, 401);
  cookie = await googleStep();
  admin = await authenticate(cookie, 2);
  enabled = false;
  assert.equal((await privacy(admin)).status, 401);
  enabled = true;
  cookie = await googleStep();
  admin = await authenticate(cookie, 3);
  await database.exec('UPDATE admin_owner_passkeys SET revoked_at = now()');
  assert.equal((await privacy(admin)).status, 401);
  cookie = await googleStep();
  assert.equal((await post('register/options', cookie, { enrollmentCode: setupCode })).status, 400);
});

test('sign-out cancels Google, pending passkey and completed admin sign-in', async () => {
  const logout = (cookie: string) => send('/api/admin/logout', cookie, {});
  const { start, path } = await startGoogle();
  assert.equal((await logout(start.cookie)).status, 200);
  assert.match((await send(path, start.cookie)).headers.location!, /state_mismatch$/);
  assert.equal(providerCalls, 0);

  const pending = await googleStep();
  const challenge = await challengeFor('register/options', pending, { enrollmentCode: setupCode });
  assert.equal((await logout(pending)).status, 200);
  assert.equal((await post('register/finish', pending, { enrollmentCode: setupCode, response: registration(challenge) })).status, 401);
  assert.equal(await status(pending), 'google_required');

  const fresh = await googleStep();
  await enroll(fresh);
  const admin = await authenticate(fresh);
  const [sid, value] = Object.entries(await storedSessions()).find(([, candidate]) => candidate.isAdmin)!;
  value.clientUserId = 'portal-fixture';
  await new Promise<void>(resolve => sessions.set(sid, value, () => resolve()));
  assert.equal((await privacy(admin)).status, 200);
  assert.equal((await logout(admin)).status, 200);
  assert.equal((await privacy(admin)).status, 401);
  const signedOut = (await storedSessions())[sid];
  assert.equal(signedOut.clientUserId, 'portal-fixture');
  assert.equal(signedOut.adminOwnerPasskeyProof, undefined);
});

const historyPath = '/api/admin/privacy/consent-history';
const address = { email: 'test@example.invalid' };
test('owner search is opt-in and refuses competing or malformed feature settings', () => {
  assert.equal(privacyMode({ PRIVACY_WORKFLOWS_ENABLED: 'true' }), 'workflows');
  assert.equal(privacyMode({ PRIVACY_OWNER_HISTORY_ENABLED: 'false', PRIVACY_WORKFLOWS_ENABLED: 'true' }), 'workflows');
  const valid = { ADMIN_OWNER_PASSKEY_ENABLED: 'true', PRIVACY_OWNER_HISTORY_ENABLED: 'true' };
  assert.equal(privacyMode({}), 'off');
  assert.equal(privacyMode(valid), 'owner_history');
  assert.equal(privacyMode({ ...valid, ADMIN_OWNER_PASSKEY_ENABLED: 'false' }), 'off');
  assert.equal(privacyMode({ ...valid, PRIVACY_OWNER_HISTORY_ENABLED: 'TRUE' }), 'off');
  for (const flag of ['PRIVACY_WORKFLOWS_ENABLED', 'PRIVACY_WORKER_ENABLED', 'PRIVACY_MAIL_SENDING_ENABLED']) {
    assert.equal(privacyMode({ ...valid, [flag]: 'true' }), 'off');
    assert.equal(privacyMode({ ...valid, [flag]: '0' }), 'off');
    assert.equal(privacyMode({ ...valid, [flag]: 'false' }), 'owner_history');
  }
});

test('owner history uses a checked passkey, named binding and exact JSON body on the passkey site', async () => {
  const cookie = await googleStep();
  assert.equal((await send(historyPath, cookie, address)).status, 401);
  await enroll(cookie);
  assert.equal((await send(historyPath, cookie, address)).status, 401);
  const admin = await authenticate(cookie);
  const capability = async () => JSON.parse((await send('/api/admin/privacy/withdrawals', admin)).body).ownerHistory;
  searchOn = false;
  assert.equal(await capability(), undefined);
  assert.equal((await send(historyPath, admin, address)).status, 503);
  searchOn = true;
  assert.equal(await capability(), true);
  assert.equal((await send(historyPath, admin)).status, 404);
  assert.equal((await send(historyPath + '?extra=true', admin, address)).status, 400);
  assert.equal((await send(historyPath, admin, { email: 'invalid' })).status, 400);
  assert.equal((await send(historyPath, admin, { ...address, filter: 'case' })).status, 400);
  assert.equal((await send(historyPath, admin, address, { Origin: 'https://other.invalid' })).status, 403);
  assert.equal((await send(historyPath, admin, address, { 'Content-Type': 'text/plain' })).status, 403);
  const saved = bindings; bindings = '{}';
  assert.equal((await send(historyPath, admin, address)).status, 403);
  bindings = saved;
  assert.equal(searchReads, 0);
  const response = await send(historyPath, admin, address);
  assert.equal(response.status, 200);
  assert.equal(response.headers['cache-control'], 'no-store');
  assert.equal(response.headers['referrer-policy'], 'no-referrer');
  assert.deepEqual(JSON.parse(response.body).result, { match: 'none' });
  const remaining = JSON.parse(response.body).accessRemainingMs;
  assert.ok(remaining > 0 && remaining <= 30 * 60 * 1000);
  assert.equal(response.body.includes(address.email), false);
  auditFailed = true;
  const failed = await send(historyPath, admin, address);
  assert.equal(failed.status, 503);
  assert.deepEqual(JSON.parse(failed.body), { code: 'privacy_unavailable' });
  await database.exec('UPDATE admin_owner_passkeys SET revoked_at = now()');
  assert.equal((await send(historyPath, admin, address)).status, 401);
  assert.equal(searchReads, 2);
});

test('a search session cannot use full workflows, public enrolment or approvals and expires after 30 minutes', async () => {
  const cookie = await googleStep();
  await enroll(cookie);
  const admin = await authenticate(cookie);
  const base = '/api/admin/privacy/workflows';
  assert.equal((await send(base + '?kind=consent', admin)).status, 503);
  assert.equal((await send('/api/email/notice', admin)).status, 503);
  for (const path of ['/api/newsletter', '/api/email/subscribe', '/api/email/confirm-subscription',
    ...['lookup', 'notices', 'cases', 'notifications', 'retention/apply', 'recovery', 'example/approve'].map(s => base + '/' + s)]) {
    assert.equal((await send(path, admin, {})).status, 503, path);
  }
  const [sid, value] = Object.entries(await storedSessions()).find(([, v]) => v.isAdmin)!;
  value.adminAuthenticatedAt = Date.now() - 31 * 60_000;
  value.adminOwnerPasskeyProof!.verifiedAt = value.adminAuthenticatedAt;
  await new Promise<void>(resolve => sessions.set(sid, value, () => resolve()));
  assert.equal((await send(historyPath, admin, address)).status, 401);
  assert.equal(searchReads, 0);
});
