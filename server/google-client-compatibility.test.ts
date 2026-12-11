// Green Elephant: exercise the installed Google client with synthetic transports only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { createRequire } from 'node:module';
import { google } from 'googleapis';
import type { Express, Request, Response as ExpressResponse } from 'express';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import type { ClientUser } from '@shared/schema';
import type { IStorage } from './storage';

async function fixture(enabled = true, connected = true) {
  const result = await build({
    stdin: { contents: 'export * from "./server/lib/googleSheets"; export * from "./server/lib/gmailClient";', resolveDir: process.cwd() },
    bundle: true, write: false, platform: 'node', format: 'cjs', packages: 'external',
    define: { 'process.env.REPLIT_CONNECTORS_HOSTNAME': '"connector.example.test"', 'process.env.REPL_IDENTITY': '"synthetic-identity"' },
    plugins: [{ name: 'no-live-connectors', setup(b) {
      b.onResolve({ filter: /^\.\/connectorGuard$/ }, () => ({ path: 'guard', namespace: 'fixture' }));
      b.onLoad({ filter: /.*/, namespace: 'fixture' }, () => ({ contents: `export async function isConnectorEnabled(){return ${enabled};}` }));
    } }],
  });
  const calls: any[] = [];
  const originalRequest = google.auth.OAuth2.prototype.request;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input, options) => {
    const url = new URL(String(input));
    assert.equal(url.hostname, 'connector.example.test');
    assert.equal((options?.headers as Record<string, string>).X_REPLIT_TOKEN, 'repl synthetic-identity');
    calls.push({ connector: url.searchParams.get('connector_names') });
    return new Response(JSON.stringify({ items: connected ? [{ settings: { access_token: 'synthetic-access', expires_at: '2099-01-01' } }] : [] }));
  };
  google.auth.OAuth2.prototype.request = async function(options: any) {
    assert.equal(this.credentials.access_token, 'synthetic-access');
    assert.equal(options.method, 'GET');
    const url = String(options.url); calls.push({ url, params: options.params });
    if (url.startsWith('https://sheets.googleapis.com/v4/spreadsheets/')) return { data: { values: [['Synthetic cell']] } } as any;
    if (url === 'https://gmail.googleapis.com/gmail/v1/users/me/threads') return { data: { threads: [{ id: 'synthetic-thread' }, { id: 'unused' }] } } as any;
    assert.equal(url, 'https://gmail.googleapis.com/gmail/v1/users/me/threads/synthetic-thread');
    return { data: { messages: [{ id: 'synthetic-message', snippet: 'Synthetic snippet', payload: { headers: [{ name: 'Subject', value: 'Synthetic subject' }, { name: 'From', value: 'sender@example.test' }] } }] } } as any;
  } as any;
  const module = { exports: {} as any };
  new Function('require', 'module', 'exports', result.outputFiles[0].text)(createRequire(import.meta.url), module, module.exports);
  return { ...module.exports, calls, restore() { globalThis.fetch = originalFetch; google.auth.OAuth2.prototype.request = originalRequest; } };
}

test('Google v183 clients preserve Sheets values and Gmail metadata requests without live traffic', async () => {
  const f = await fixture();
  try {
    assert.deepEqual(await f.getSheetData('synthetic-sheet', 'A1:B2'), [['Synthetic cell']]);
    const threads = await f.harvestEmailChains('subject:synthetic', 1);
    assert.equal(threads.length, 1); assert.equal(threads[0].subject, 'Synthetic subject');
    assert.equal(threads[0].messages[0].body, 'Synthetic snippet');
    assert.match(f.calls[1].url, /\/synthetic-sheet\/values\/A1%3AB2$/);
    const list = f.calls.find((c: any) => c.params?.q);
    assert.equal(list.params.q, 'subject:synthetic'); assert.equal(list.params.maxResults, 1);
    const detail = f.calls.at(-1);
    assert.equal(detail.params.format, 'metadata');
    assert.deepEqual(detail.params.metadataHeaders, ['From', 'To', 'Subject', 'Date']);
  } finally { f.restore(); }
});
test('disabled connectors never request credentials or Google APIs', async () => {
  const f = await fixture(false);
  try {
    assert.deepEqual(await f.getSheetData('synthetic', 'A1'), []);
    await assert.rejects(f.harvestEmailChains('synthetic'), /disabled/);
    assert.deepEqual(f.calls, []);
  } finally { f.restore(); }
});
test('missing connector configuration returns useful errors and never reaches Google', async () => {
  const f = await fixture(true, false);
  try {
    await assert.rejects(f.getSheetData('synthetic', 'A1'), /Google Sheet not connected/);
    await assert.rejects(f.harvestEmailChains('synthetic'), /Gmail connector not configured/);
    assert.ok(f.calls.every((c: any) => c.connector && !c.url));
  } finally { f.restore(); }
});

type PortalHandler = (req: Request, res: ExpressResponse) => Promise<void>;

async function portalGoogleFixture(configuredOrigin?: string, storage: Partial<IStorage> = {}) {
  const result = await build({
    entryPoints: ['server/portal-auth.ts'],
    bundle: true,
    write: false,
    platform: 'node',
    format: 'cjs',
    packages: 'external',
    define: {
      'process.env.PUBLIC_SITE_URL': JSON.stringify(configuredOrigin) ?? 'undefined',
      'process.env.GOOGLE_CLIENT_ID': '"synthetic-client"',
      'process.env.GOOGLE_CLIENT_SECRET': '"synthetic-secret"',
    },
    plugins: [{
      name: 'no-live-portal-services',
      setup(builder) {
        builder.onResolve({ filter: /^\.\/(auth|storage|email-notifications)$/ }, (args) => ({
          path: args.path,
          namespace: 'portal-fixture',
        }));
        builder.onLoad({ filter: /.*/, namespace: 'portal-fixture' }, () => ({
          contents: `
            function unexpectedCall() { throw new Error('Unexpected portal dependency call'); }
            export const requireAdminAuth = unexpectedCall;
            export const sendPasswordResetEmail = unexpectedCall;
            export const storage = new Proxy(fixtureStorage, {
              get(target, property) {
                return Object.hasOwn(target, property) ? target[property] : unexpectedCall();
              },
            });
          `,
        }));
      },
    }],
  });
  const module = { exports: {} as typeof import('./portal-auth') };
  new Function('require', 'module', 'exports', 'fixtureStorage', result.outputFiles[0].text)(
    createRequire(import.meta.url), module, module.exports, storage,
  );
  const routes = new Map<string, PortalHandler>();
  const app = {
    get(path: string, handler: PortalHandler) { routes.set(path, handler); },
    post() {},
    delete() {},
  };
  module.exports.registerPortalRoutes(app as unknown as Express);
  const start = routes.get('/api/portal/auth/google');
  const callback = routes.get('/api/portal/auth/google/callback');
  assert.ok(start && callback);
  return { start, callback, getBaseUrl: module.exports.getBaseUrl };
}

test('portal Google start and exchange share the validated callback origin', async (t) => {
  const cases = [
    { configured: undefined, expected: 'https://greenelephant.org' },
    { configured: '', expected: 'https://greenelephant.org' },
    { configured: 'https://custom.example/', expected: 'https://custom.example' },
    { configured: 'https://www.greenelephant.org', expected: 'https://www.greenelephant.org' },
  ];
  const exchangeUris: (string | null)[] = [];
  t.mock.method(globalThis, 'fetch', async (url: Parameters<typeof fetch>[0], options?: RequestInit) => {
    assert.equal(String(url), 'https://oauth2.googleapis.com/token');
    assert.equal(options?.method, 'POST');
    assert.ok(options?.body instanceof URLSearchParams);
    exchangeUris.push(options.body.get('redirect_uri'));
    return Response.json({});
  });

  for (const { configured, expected } of cases) {
    const { start, callback, getBaseUrl } = await portalGoogleFixture(configured);
    const redirects: string[] = [];
    const response = { redirect(location: string) { redirects.push(location); } } as unknown as ExpressResponse;
    const session = {
      googleOAuthState: undefined as string | undefined,
      save(done: () => void) { done(); },
    };
    const request = {
      session,
      headers: {
        host: configured === 'https://www.greenelephant.org' ? 'www.greenelephant.org' : 'different.example',
        'x-forwarded-host': 'www.greenelephant.org',
      },
    };
    await start(request as unknown as Request, response);
    const authUrl = new URL(redirects[0]);
    const expectedUri = `${expected}/api/portal/auth/google/callback`;
    assert.equal(authUrl.origin, 'https://accounts.google.com');
    assert.equal(authUrl.searchParams.get('redirect_uri'), expectedUri);
    assert.equal(authUrl.searchParams.get('scope'), 'openid email profile');
    const state = authUrl.searchParams.get('state');
    assert.ok(state);
    assert.equal(state, session.googleOAuthState);
    const exchangeCount = exchangeUris.length;
    await callback({
      session,
      headers: { host: 'another.example', 'x-forwarded-host': 'another-forwarded.example' },
      query: { code: 'synthetic-code', state },
    } as unknown as Request, response);
    assert.equal(redirects.at(-1), '/portal/login?error=token_failed');
    assert.deepEqual(exchangeUris.slice(exchangeCount), [expectedUri]);
    assert.equal(session.googleOAuthState, undefined);
    assert.equal(getBaseUrl(request as unknown as Request), configured ? expected : 'https://www.greenelephant.org');
  }
  assert.equal(exchangeUris.length, cases.length);

  const { start } = await portalGoogleFixture('https://preview.replit.dev');
  const redirects: string[] = [];
  await start({} as Request, { redirect(location: string) { redirects.push(location); } } as unknown as ExpressResponse);
  assert.deepEqual(redirects, ['/portal/login?error=dev_google']);
});


test('direct www portal Google start moves to the canonical host before saving OAuth state', async () => {
  const { start } = await portalGoogleFixture();
  const redirects: string[] = [];
  const session = {
    save() { assert.fail('OAuth session state should be saved on the canonical host only'); },
  };
  await start({
    session,
    headers: { host: 'WWW.greenelephant.org:443', 'x-forwarded-host': 'forwarded.example' },
  } as unknown as Request, {
    redirect(location: string) { redirects.push(location); },
  } as unknown as ExpressResponse);
  assert.deepEqual(redirects, ['https://greenelephant.org/api/portal/auth/google']);
  assert.equal('googleOAuthState' in session, false);
});


test('portal Google callback grants a session only when the account link succeeds', async (t) => {
  const email = 'portal-account@example.test';
  const googleId = 'synthetic-google-id';
  const account = { id: 'existing-portal-account', email, googleId: null } as ClientUser;
  let linkAccepted = false;
  let linkAttempts = 0;
  let purchaseReads = 0;
  t.mock.method(globalThis, 'fetch', async (url: Parameters<typeof fetch>[0]) => {
    if (String(url) === 'https://oauth2.googleapis.com/token') {
      return Response.json({ access_token: 'synthetic-access' });
    }
    assert.equal(String(url), 'https://www.googleapis.com/oauth2/v2/userinfo');
    return Response.json({ id: googleId, email, name: 'Synthetic profile', verified_email: true });
  });
  const { callback } = await portalGoogleFixture(undefined, {
    getAdminSetting: async () => undefined,
    getAdminUserByEmail: async () => undefined,
    getClientUserByGoogleId: async () => undefined,
    getClientUserByEmail: async () => account,
    linkClientUserToGoogle: async (id, profile) => {
      linkAttempts += 1;
      assert.equal(id, account.id);
      assert.equal(profile.email, email);
      assert.equal(profile.googleId, googleId);
      return linkAccepted;
    },
    getSatellitescanPurchasesByEmail: async () => { purchaseReads += 1; return []; },
  });

  for (const accepted of [false, true]) {
    linkAccepted = accepted;
    const redirects: string[] = [];
    let saves = 0;
    const session = {
      googleOAuthState: 'synthetic-state',
      clientUserId: undefined as string | undefined,
      clientEmail: undefined as string | undefined,
      save(done: () => void) { saves += 1; done(); },
    };
    await callback({ session, query: { code: 'synthetic-code', state: session.googleOAuthState } } as unknown as Request, {
      redirect(location: string) { redirects.push(location); },
    } as unknown as ExpressResponse);
    assert.deepEqual(redirects, [accepted ? '/portal' : '/portal/login?error=callback_failed']);
    assert.equal(session.clientUserId, accepted ? account.id : undefined);
    assert.equal(session.clientEmail, accepted ? email : undefined);
    assert.equal(saves, accepted ? 1 : 0);
    assert.equal(purchaseReads, accepted ? 1 : 0);
  }
  assert.equal(linkAttempts, 2);
});

test('the portal Google link write preserves the first identity across overlapping requests', async (t) => {
  const client = new PGlite();
  t.after(() => client.close());
  await client.exec(`CREATE TABLE client_users (
    id varchar PRIMARY KEY, email text UNIQUE NOT NULL, google_id text UNIQUE, name text, avatar_url text
  );
  INSERT INTO client_users (id, email, google_id, name, avatar_url) VALUES
    ('linked', 'already-linked@example.test', 'existing-google-id', 'Existing name', 'https://example.test/old.png'),
    ('unlinked', 'portal-account@example.test', NULL, 'Local name', NULL);`);
  const result = await build({
    entryPoints: ['server/storage.ts'], bundle: true, write: false, platform: 'node', format: 'cjs', packages: 'external',
    plugins: [{
      name: 'in-memory-portal-link-store',
      setup(builder) {
        builder.onResolve({ filter: /^\.\/db$/ }, () => ({ path: 'db', namespace: 'portal-link-db' }));
        builder.onLoad({ filter: /^db$/, namespace: 'portal-link-db' }, () => ({ contents: 'export const db = fixtureDb;' }));
      },
    }],
  });
  const module = { exports: {} as typeof import('./storage') };
  new Function('require', 'module', 'exports', 'fixtureDb', result.outputFiles[0].text)(
    createRequire(import.meta.url), module, module.exports, drizzle(client),
  );
  const { storage } = module.exports;
  const profile = { email: 'already-linked@example.test', name: 'Google profile', avatarUrl: 'https://example.test/new.png' };
  assert.equal(await storage.linkClientUserToGoogle('linked', { ...profile, googleId: 'different-google-id' }), false);
  const linked = await client.query('SELECT google_id, name, avatar_url FROM client_users WHERE id = $1', ['linked']);
  assert.deepEqual(linked.rows, [{ google_id: 'existing-google-id', name: 'Existing name', avatar_url: 'https://example.test/old.png' }]);

  const firstProfile = { ...profile, email: 'portal-account@example.test' };
  assert.equal(await storage.linkClientUserToGoogle('unlinked', {
    ...firstProfile, email: 'previous-email@example.test', googleId: 'out-of-date-id',
  }), false);
  const proposedIds = ['first-google-id', 'second-google-id'];
  const outcomes = await Promise.all(proposedIds.map(googleId => storage.linkClientUserToGoogle('unlinked', { ...firstProfile, googleId })));
  assert.equal(outcomes.filter(Boolean).length, 1);
  const winner = proposedIds[outcomes.indexOf(true)];
  assert.equal(await storage.linkClientUserToGoogle('unlinked', { ...firstProfile, googleId: winner }), true);
  const saved = await client.query('SELECT google_id, name, avatar_url FROM client_users WHERE id = $1', ['unlinked']);
  assert.deepEqual(saved.rows, [{ google_id: winner, name: 'Local name', avatar_url: firstProfile.avatarUrl }]);
});
