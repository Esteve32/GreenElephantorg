import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { Express, Request, Response } from 'express';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { ChoiceEvidence } from '../client/src/components/admin/OwnerConsentHistory';
import { SITE_ORIGIN } from '@shared/page-metadata';
import { pilotMarketingNotice } from '@shared/pilot-marketing-notice';
import { setOwnerPasskeyChecked } from './admin-mfa-session';
import { PrivacyWorkflowError } from './privacy-workflow-store';
import { registerPilotOwnerRoutes } from './privacy-pilot-owner-routes';

function fixture() {
  const inbox = 'pilot@example.test';
  const owner = { email: 'owner@example.test', id: 'owner', role: 'super_admin', isActive: 'true', googleId: '12345' };
  const verifiedAt = Date.now();
  const session = { isAdmin: true, adminUserId: owner.id, adminGoogleSubject: owner.googleId, adminAuthenticatedAt: verifiedAt,
    adminOwnerPasskeyProof: { credentialId: 'fixture-only', verifiedAt } };
  setOwnerPasskeyChecked(session, true);
  const jobs = [{ id: randomUUID(), kind: 'confirmation', state: 'pending_approval' },
    { id: randomUUID(), kind: 'confirmation_receipt', state: 'pending_approval' }];
  const fingerprint = 'c'.repeat(64), sent: string[] = [], approvals: string[] = [];
  const state = { configured: true, mail: false, connector: true, active: false, cc: [] as string[] };
  const routes = new Map<string, (req: Request, res: Response) => Promise<unknown>>();
  const app = { get: (path, handler) => routes.set('GET '+path,handler), post: (path, handler) => routes.set('POST '+path,handler) } as Express;
  const deps = {
    inbox: () => state.configured ? inbox : undefined, owner: () => owner.email, bindings: () => JSON.stringify({owner:owner.googleId}),
    findAdmin: async () => owner, mailEnabled: () => state.mail, mailReady: async () => state.connector,
    store: {
      async publicNotice(scope) {
        assert.equal(scope, inbox);
        if (!state.active) throw new PrivacyWorkflowError('unavailable');
        return {...pilotMarketingNotice, version:pilotMarketingNotice.noticeVersion};
      },
      async publishNotice(actor, value, scope) {
        assert.equal(actor.id, owner.id); assert.equal(scope, inbox);
        assert.equal(value.english, pilotMarketingNotice.english); assert.equal(value.french, pilotMarketingNotice.french); state.active = true;
      },
    },
    operations: {
      async pilotJobs(actor, scope) { assert.equal(actor.id, owner.id); assert.equal(scope, inbox); return jobs; },
      async preview(actor, id, scope) {
        assert.equal(scope, inbox); assert.equal(actor.id, owner.id);
        return { version: 1, fingerprint, envelope: { to:[inbox], cc:state.cc, from:owner.email, replyTo:owner.email,
          subject:jobs.find(j=>j.id===id)!.kind, text:'Reviewed copy' } };
      },
      async approve(actor, id, input, scope) { assert.equal(actor.id,owner.id); assert.equal(scope,inbox); assert.equal(input.fingerprint,fingerprint); approvals.push(id); },
      async dispatch(id, send, enabled, scope) { assert.ok(enabled); assert.equal(scope,inbox); await send({},id); return {state:'accepted'}; }
    },
    async send(_draft, id) { sent.push(id); return {providerId:'synthetic'}; }
  };
  registerPilotOwnerRoutes(app, deps as unknown as Parameters<typeof registerPilotOwnerRoutes>[1]);
  async function call(path='', body?:object, origin=SITE_ORIGIN) {
    const url='/api/admin/privacy/pilot'+path;
    const method=body===undefined?'GET':'POST';
    const req={session,method,originalUrl:url,body,get:()=>origin,is:()=>true} as unknown as Request;
    let status=200, result;
    const response={ set:()=>response, status:code=>{status=code;return response}, end:()=>response, json:x=>{result=x;return response} };
    await routes.get(method+' '+url)!(req,response as unknown as Response);
    return {status, result};
  }
  return {state,session,call,jobs,fingerprint,sent,approvals};
}

test('only a currently checked owner passkey can open the private rehearsal',async()=>{
  const f=fixture();assert.equal((await f.call()).status,200);
  setOwnerPasskeyChecked(f.session,false);
  assert.equal((await f.call()).status,403);
  setOwnerPasskeyChecked(f.session,true);
  f.session.adminAuthenticatedAt -= 31*60_000;
  f.session.adminOwnerPasskeyProof.verifiedAt = f.session.adminAuthenticatedAt;
  assert.equal((await f.call()).status,403);
  f.state.configured=false;
  assert.equal((await f.call()).status,404);
});
test('only same-site explicit activation can select the fixed bilingual notice for this inbox',async()=>{
  const f=fixture(), body={mutationId:randomUUID()};
  assert.equal((await f.call('/notice',body,'https://other.example.test')).status,403);
  assert.equal((await f.call('/notice',{...body,english:'changed'})).status,400);
  assert.equal(f.state.active,false);
  assert.equal((await f.call('/notice',body)).status,200);
  assert.equal(f.state.active,true);assert.deepEqual(f.sent,[]);
});
test('manual preview and send are bounded to one reviewed current message and a ready connector',async()=>{
  const f=fixture();
  const job=f.jobs[0], body={id:job.id,kind:job.kind};
  const send={...body,fingerprint:f.fingerprint,version:1};
  assert.equal((await f.call('/review',{...body,id:randomUUID()})).status,409);
  assert.equal((await f.call('/review',body)).status,200);assert.deepEqual(f.sent,[]);
  assert.equal((await f.call('/send',send)).status,503);
  f.state.mail=true; f.state.connector=false;
  assert.equal((await f.call('/send',send)).status,503);
  f.state.connector=true;
  assert.equal((await f.call('/send',{...send,version:2})).status,409);
  assert.equal((await f.call('/send',{...send,kind:'confirmation_receipt'})).status,409);
  f.state.cc=['another@example.test']; assert.equal((await f.call('/send',send)).status,409);
  assert.deepEqual(f.approvals,[]); assert.deepEqual(f.sent,[]);
  f.state.cc=[];
  assert.equal((await f.call('/send',send)).status,200);
  assert.deepEqual(f.approvals,[job.id]); assert.deepEqual(f.sent,[job.id]);
});
test('consent history labels the date of a rehearsal confirmation',()=>{
  const text=renderToStaticMarkup(createElement(ChoiceEvidence,{result:{match:'one',suppressed:false,ledgerWithdrawalAt:null,
    currentNoticeVersion:null,incomplete:false,history:[{action:'confirmed',recordedAt:'2026-12-16T10:00:00Z',
      source:'email_address_confirmation',noticeVersion:pilotMarketingNotice.noticeVersion,rehearsal:true}]}}));
  assert.match(text,/Last confirmation in this history · One-inbox test/);
  assert.match(text,/Consent confirmed · One-inbox test/);assert.match(text,/outside newsletter sends/);
});
