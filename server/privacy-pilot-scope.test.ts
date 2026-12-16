import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import type { Express, Request, Response } from 'express';
import type { SessionData } from 'express-session';
import { SITE_ORIGIN } from '@shared/page-metadata';
import { setOwnerPasskeyChecked } from './admin-mfa-session';
import { privacyMode, privacyRehearsalInbox } from './privacy-mode';
import { createPilotTransport } from './privacy-pilot-transport';
import { registerPublicConsentRoutes } from './privacy-workflow-routes';
import type { PrivacyWorkflowStore } from './privacy-workflow-store';

const mailbox = 'rehearsal@example.test';
const configured = {
  ADMIN_OWNER_PASSKEY_ENABLED: 'true', PRIVACY_OWNER_HISTORY_ENABLED: 'true', PRIVACY_REHEARSAL_INBOX: mailbox,
};
test('one-inbox rehearsal stays inside owner history, with malformed configuration leaving the search usable', () => {
  for (const inbox of [undefined, '', 'not-an-address', mailbox+',second@example.test']) {
    const env = {...configured, PRIVACY_REHEARSAL_INBOX: inbox};
    assert.equal(privacyMode(env), 'owner_history');
    assert.equal(privacyRehearsalInbox(env), undefined);
  }
  assert.equal(privacyRehearsalInbox({...configured, PRIVACY_REHEARSAL_INBOX:' '+mailbox.toUpperCase()+' '}), mailbox);
  for (const setting of ['PRIVACY_WORKFLOWS_ENABLED','PRIVACY_WORKER_ENABLED','PRIVACY_MAIL_SENDING_ENABLED']) {
    const env = {...configured,[setting]:'true'};
    assert.equal(privacyMode(env),'off');
    assert.equal(privacyRehearsalInbox(env),undefined);
  }
  assert.equal(privacyMode({PRIVACY_WORKFLOWS_ENABLED:'true',PRIVACY_REHEARSAL_INBOX:mailbox}), 'off');
  assert.equal(privacyMode({PRIVACY_WORKFLOWS_ENABLED:'true'}), 'workflows');
});

function fixture() {
  const routes = new Map<string,(req: Request,res: Response) => Promise<unknown>>();
  const app = {
    get: (path:string,fn:any) => routes.set('GET '+path,fn),
    post: (path:string,fn:any) => routes.set('POST '+path,fn),
  } as unknown as Express;
  const calls: string[] = [];
  const actor = {id:'owner',email:'owner@example.test',googleId:'123',role:'super_admin',isActive:'true'};
  const authenticatedAt = Date.now();
  const session: Partial<SessionData> = {isAdmin:true,adminUserId:actor.id,adminGoogleSubject:'123',adminAuthenticatedAt:authenticatedAt,
    adminOwnerPasskeyProof:{credentialId:'local-only',verifiedAt:authenticatedAt}};
  const info = {id:randomUUID(),purpose:'marketing_updates',version:'draft-1',
    english:'Receive optional workshop invitations and learning tips.',french:'Recevoir les invitations aux ateliers et les conseils facultatifs.'};
  const store = {
    publicNotice:async (scope:string)=>{calls.push('notice '+scope);return info;},
    requestSubscription:async (_:unknown,scope:string)=>{calls.push('request '+scope);},
    confirm:async (_:string,_token:string,scope:string)=>{calls.push('confirm '+scope);return {contactId:'fixture'};},
    refuse:async (_:string,_token:string,scope:string)=>{calls.push('refuse '+scope);},
  } as unknown as PrivacyWorkflowStore;
  registerPublicConsentRoutes(app,{store,enabled:()=>false,siteUrl:()=>SITE_ORIGIN,unsubscribeSecret:()=>'a'.repeat(32),
    pilot:{owner:()=>actor.email,inbox:()=>mailbox,bindings:()=>'{"owner":"123"}',findAdmin:async()=>actor}});
  const request = async (method:string,path:string,options:{body?:unknown;origin?:string;query?:Record<string,string>}={})=>{
    let status=200;
    let body:unknown;
    const response={
      set:()=>response, status:(value:number)=>{status=value;return response;}, type:()=>response,
      end:()=>response, send:(value:unknown)=>{body=value;return response;}, json:(value:unknown)=>{body=value;return response;},
    };
    const req={method,originalUrl:path,session,ip:'loopback',get:(name:string)=>name==='origin'?options.origin:undefined,
      is:(type:string)=> type==='application/x-www-form-urlencoded',body:options.body,query:options.query||{}};
    await routes.get(method+' '+path)!(req as unknown as Request,response as unknown as Response);
    return {status,body};
  };
  return {request,session,calls,noticeId:info.id};
}

test('the preference form uses the fresh checked owner session and only the single configured address',async()=>{
  const f=fixture(), path='/api/email/preferences';
  assert.equal((await f.request('GET',path)).status,403);
  setOwnerPasskeyChecked(f.session,true);
  const form=await f.request('GET',path);
  assert.equal(form.status,200);
  assert.match(String(form.body),/One-inbox rehearsal/);
  const body={email:mailbox,positiveChoice:'yes',noticeId:f.noticeId,mutationId:randomUUID()};
  assert.equal((await f.request('POST',path,{body})).status,403);
  assert.equal((await f.request('POST',path,{body:{...body,email:'second@example.test'},origin:SITE_ORIGIN})).status,400);
  const requested=await f.request('POST',path,{body,origin:SITE_ORIGIN});
  assert.equal(requested.status,202);
  assert.match(String(requested.body),/Rehearsal request received/);
  setOwnerPasskeyChecked(f.session,false);
  assert.equal((await f.request('POST',path,{body,origin:SITE_ORIGIN})).status,403);
  assert.deepEqual(f.calls,['notice '+mailbox,'request '+mailbox]);
});

test('public signup remains closed and private confirm/refuse pass the inbox constraint to storage',async()=>{
  const f=fixture(), path='/api/email/confirm-subscription', query={challenge:randomUUID(),token:'x'.repeat(43)};
  assert.equal((await f.request('GET','/api/email/notice')).status,503);
  for (const signup of ['/api/newsletter','/api/email/subscribe'])
    assert.equal((await f.request('POST',signup,{origin:SITE_ORIGIN})).status,503);
  assert.equal((await f.request('GET',path,{query})).status,200);
  assert.deepEqual(f.calls,[]);
  for (const choice of ['confirm','refuse']) {
    const result=await f.request('POST',path,{query,body:{choice}});
    assert.equal(result.status,200);
    assert.match(String(result.body),/excluded from both newsletter groups/);
  }
  assert.deepEqual(f.calls,['confirm '+mailbox,'refuse '+mailbox]);
});

test('the provider boundary rechecks the approved destination and sends only the permitted fields',async()=>{
  const key='privacy:'+randomUUID();
  const mail={from:'reply@example.test',replyTo:'reply@example.test',to:[mailbox],cc:[],subject:'fixture',text:'fixture',html:'fixture'};
  let allowed: string|undefined = mailbox;
  let acquireCount=0;
  const submitted:unknown[]=[];
  const deliver=createPilotTransport(()=>allowed,async()=>{
    acquireCount++;
    return async(message,operation,id)=>{submitted.push(message);assert.equal(operation,key);assert.ok(key.endsWith(id));return {providerId:'fixture'};};
  });
  for(const envelope of [{...mail,to:[]},{...mail,to:['second@example.test']},{...mail,to:[mailbox,mailbox]},{...mail,cc:['second@example.test']}])
    await assert.rejects(deliver(envelope,key));
  assert.equal(acquireCount,0);
  await deliver({...mail,bcc:['unexpected@example.test']} as typeof mail,key);
  assert.deepEqual(submitted,[{to:[mailbox],from:mail.from,replyTo:mail.replyTo,subject:'fixture',text:'fixture',html:'fixture'}]);
  const changed=createPilotTransport(()=>allowed,async()=>{
    allowed=undefined;
    return async()=>{assert.fail('provider submission after deactivation');};
  });
  await assert.rejects(changed(mail,key));
});
