import test,{before,after,beforeEach} from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import type { Server } from 'node:http';
import { randomUUID } from 'node:crypto';
import { registerPrivacyWorkflowRoutes,registerPublicConsentRoutes } from './privacy-workflow-routes';
let server:Server,origin:string,session:any,enabled=true,calls:string[]=[];
const actor={id:'owner',email:'owner@example.test',googleId:'123',role:'super_admin',isActive:'true'};
before(async()=>{const app=express();app.use(express.json());app.use(express.urlencoded({extended:false}));app.use((req,_res,next)=>{req.session=session;next();});
 const store={list:async()=>{calls.push('list');return{records:[],nextCursor:null};},intakeCase:async()=>{calls.push('case');return{caseId:'fixture-case'};},publicNotice:async()=>{calls.push('notice');return{id:randomUUID(),purpose:'marketing_updates',version:'1',english:'Please send me the optional learning updates.',french:'Envoyez-moi les actualités facultatives.'};},requestSubscription:async()=>{calls.push('pending');},confirm:async()=>{calls.push('confirm');return {contactId:'fixture-person'};},refuse:async()=>{calls.push('refuse');}} as any;
 registerPrivacyWorkflowRoutes(app,{store,enabled:()=>enabled,owner:()=>actor.email,bindings:()=>JSON.stringify({owner:'123'}),siteUrl:()=>origin,findAdmin:async()=>actor});registerPublicConsentRoutes(app,{store,enabled:()=>enabled,siteUrl:()=>origin,unsubscribeSecret:()=>"fictional-test-withdrawal-key".repeat(2)});server=await new Promise<Server>(resolve=>{const s=app.listen(0,'127.0.0.1',()=>resolve(s));});const a=server.address();assert.ok(a&&typeof a!=='string');origin='http://127.0.0.1:'+a.port;
});
after(async()=>{await new Promise<void>((resolve,reject)=>server.close(e=>e?reject(e):resolve()));});
beforeEach(()=>{session=undefined;enabled=true;calls=[];});
const login=()=>{session={isAdmin:true,adminUserId:'owner',adminGoogleSubject:'123',adminAuthenticatedAt:Date.now(),adminMfaVerified:true,adminGoogleAuthTime:1000};};
const path='/api/admin/privacy/workflows';
test('disabled and unauthorized routes cannot read records; restricted headers survive errors',async()=>{enabled=false;let r=await fetch(origin+path+'?kind=case');assert.equal(r.status,503);enabled=true;r=await fetch(origin+path+'?kind=case');assert.equal(r.status,401);assert.equal(r.headers.get('cache-control'),'no-store');assert.deepEqual(calls,[]);});
test('fresh bound MFA access permits audited store reads; invalid pagination and expired access cannot query',async()=>{login();let r=await fetch(origin+path+'?kind=case');assert.equal(r.status,200);assert.deepEqual(calls,['list']);r=await fetch(origin+path+'?kind=case&email=private@example.test');assert.equal(r.status,400);session.adminAuthenticatedAt=Date.now()-31*60000;r=await fetch(origin+path+'?kind=case');assert.equal(r.status,403);assert.deepEqual(calls,['list']);});
test('operator mutation requires exact origin and refuses forged mailbox-source intake',async()=>{login();const data={mutationId:randomUUID(),source:'operator',sourceId:'synthetic-id',receivedAt:new Date().toISOString(),kind:'access'};const post=(body:any,site=origin)=>fetch(origin+path+'/cases',{method:'POST',headers:{'Content-Type':'application/json',Origin:site},body:JSON.stringify(body)});assert.equal((await post(data,'https://other.example.test')).status,403);assert.equal((await post({...data,source:'gmail'})).status,400);assert.deepEqual(calls,[]);assert.equal((await post(data)).status,200);assert.deepEqual(calls,['case']);});
test('signup cannot infer positive choice or grant immediately; confirmation GET never mutates',async()=>{const data={email:'person@example.test',noticeId:randomUUID(),mutationId:randomUUID(),positiveChoice:true};const post=(body:any)=>fetch(origin+'/api/email/subscribe',{method:'POST',headers:{'Content-Type':'application/json',Origin:origin},body:JSON.stringify(body)});assert.equal((await post({...data,positiveChoice:false})).status,400);assert.equal((await post(data)).status,202);const q='?challenge='+randomUUID()+'&token='+'A'.repeat(43);const r=await fetch(origin+'/api/email/confirm-subscription'+q);assert.equal(r.status,200);assert.match(await r.text(),/method="post"/);assert.deepEqual(calls,['pending']);assert.equal((await fetch(origin+'/api/email/confirm-subscription'+q,{method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded'},body:'choice=refuse'})).status,200);assert.deepEqual(calls,['pending','refuse']);});

test('only an explicit single choice can confirm or refuse a subscription',async()=>{
 const url=origin+'/api/email/confirm-subscription?challenge='+randomUUID()+'&token='+'A'.repeat(43);
 const post=(body:string)=>fetch(url,{method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded'},body});
 for(const body of ['','choice=','choice=maybe','choice=refuse&choice=confirm','choice=confirm&unexpected=yes']){
  assert.equal((await post(body)).status,400);
  assert.deepEqual(calls,[]);
 }
 const confirmed=await post('choice=confirm');
 assert.equal(confirmed.status,200);
 assert.match(await confirmed.text(),/href="\/api\/email\/unsubscribe\?contact=fixture-person&amp;token=[a-f0-9]{64}"/);
 assert.equal((await post('choice=refuse')).status,200);
 assert.deepEqual(calls,['confirm','refuse']);
});


test('the public form needs the active notice, the origin and a single explicit yes', async () => {
 const path = origin + '/api/email/preferences';
 enabled = false;
 assert.equal((await fetch(path)).status,503);
 assert.deepEqual(calls,[]);
 enabled = true;
 const opened = await fetch(path);
 assert.equal(opened.status,200);
 assert.equal(opened.headers.get('cache-control'),'no-store');
 assert.equal(opened.headers.get('referrer-policy'),'same-origin');
 assert.match(await opened.text(),/Envoyez-moi les actualités facultatives/);
 const fields = {email:'fixture@example.test',noticeId:randomUUID(),mutationId:randomUUID()};
 const post = (body:URLSearchParams, site=origin) => fetch(path,{method:'POST',headers:{Origin:site},body});
 assert.equal((await post(new URLSearchParams(fields))).status,400);
 const positive = new URLSearchParams({...fields,positiveChoice:'yes'});
 assert.equal((await post(positive,'https://different.example.test')).status,403);
 assert.deepEqual(calls,['notice']);
 const response = await post(positive);
 assert.equal(response.status,202);
 assert.doesNotMatch(await response.text(),/fixture@example|token=|challenge=/);
 assert.deepEqual(calls,['notice','pending']);
});
