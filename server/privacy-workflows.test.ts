import { pilotMarketingNotice } from '../shared/pilot-marketing-notice';
import { createDatabaseWithdrawal } from './marketing-withdrawal-database';
import { privacyMode } from './privacy-mode';
import { readOwnerHistory } from './privacy-owner-history';
import { operationKey } from './delivery-security';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { ChoiceEvidence } from '../client/src/components/admin/OwnerConsentHistory';
import test,{before,beforeEach,after} from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { createPrivacyWorkflowStore,recordWorkflowWithdrawal,confirmationToken } from './privacy-workflow-store';
import { createPrivacyOperations,weeklyOccurrence } from './privacy-workflow-operations';
import { createMarketingPermissionGate } from './marketing-permission-store';
import { monthReviewTarget } from '../shared/privacy-workflows';
let client:PGlite,store:ReturnType<typeof createPrivacyWorkflowStore>,ops:ReturnType<typeof createPrivacyOperations>,database:any;
const actor={id:'owner',email:'owner@example.test',googleId:'123',isActive:'true',role:'super_admin'};
const key=Buffer.alloc(32,7);let clock=new Date('2026-10-15T10:00:00Z');
const mail={from:'Green Elephant <privacy@example.test>',replyTo:'reply@example.test',aliases:['privacy@example.test','owner@example.test'],traceCc:['email@estevepannetier.com'],origin:'https://example.test',confirmationKey:key,weeklyRecipients:{owner:'owner@example.test',daily:'daily@example.test'}};
const query=async(sql:string,args:any[]=[])=> (await client.query<any>(sql,args)).rows;
const row=async(id:string)=>(await query('SELECT * FROM privacy_workflow_records WHERE id=$1',[id]))[0];
const consent=async()=>(await query("SELECT * FROM privacy_workflow_records WHERE kind='consent'"))[0];
const jobs=async() => query("SELECT * FROM privacy_workflow_records WHERE kind='attention' ORDER BY scope_key");
async function notice(version='1'){const r=await store.publishNotice(actor,{mutationId:randomUUID(),purpose:'marketing_updates',noticeVersion:version,english:'Receive optional Green Elephant learning updates. Unsubscribe at any time.',french:'Recevez les actualités facultatives de Green Elephant. Désinscription à tout moment.',reviewRef:'synthetic-owner-review'});return r.record.id;}
async function pending(){const noticeId=await notice(),mutationId=randomUUID();await store.requestSubscription({email:'person@example.test',noticeId,mutationId});return{noticeId,challenge:mutationId,token:confirmationToken(mutationId,key)};}
async function intake(sourceId='request-one'){return store.intakeCase({mutationId:randomUUID(),source:'operator',sourceId,receivedAt:clock.toISOString(),kind:'access'},actor);}
async function action(id:string,name:string,extra:Record<string,unknown>={}){const r=await row(id);return store.caseAction(actor,id,{mutationId:randomUUID(),expectedVersion:r.version,action:name,reason:'synthetic operator review',...extra});}
before(async()=>{
 client=new PGlite();
 await client.exec(`CREATE TABLE contacts(id varchar PRIMARY KEY DEFAULT gen_random_uuid(),email text UNIQUE NOT NULL,name text,consent_given text NOT NULL,consent_text text NOT NULL,consented_at timestamp NOT NULL DEFAULT now(),source text NOT NULL,channels_reached text[],created_at timestamp NOT NULL DEFAULT now(),notion_page_id text,notion_synced_at timestamp,scan_submitted_at timestamp);
 CREATE TABLE newsletter_subscriptions(id varchar PRIMARY KEY DEFAULT gen_random_uuid(),contact_id varchar NOT NULL,created_at timestamp NOT NULL DEFAULT now());
 CREATE TABLE admin_settings(key varchar PRIMARY KEY,value text NOT NULL,updated_at timestamp NOT NULL DEFAULT now());
 CREATE TABLE admin_users(id varchar PRIMARY KEY,email text UNIQUE NOT NULL,name text,avatar_url text,google_id text UNIQUE,role text NOT NULL,is_active text NOT NULL,invited_by text,created_at timestamp NOT NULL DEFAULT now(),last_login_at timestamp);
 CREATE TABLE audit_logs(id varchar PRIMARY KEY DEFAULT gen_random_uuid(),user_email text NOT NULL,action_type text NOT NULL,resource text,details jsonb,ip_address text,created_at timestamp NOT NULL DEFAULT now());`);
 await client.exec(await readFile('migrations/20261008_privacy_preference_events.sql','utf8'));
 await client.exec(await readFile('migrations/20261015_privacy_workflows.sql','utf8'));
 database=drizzle(client);store=createPrivacyWorkflowStore(database,{ownerEmail:()=>actor.email,confirmationKey:()=>key,now:()=>clock});
 ops=createPrivacyOperations(database,{ownerEmail:()=>actor.email,mailConfiguration:async()=>structuredClone(mail),now:()=>clock});
});
beforeEach(async()=>{clock=new Date('2026-10-15T10:00:00Z');await client.exec(`DROP TRIGGER IF EXISTS reject_history ON privacy_workflow_events;TRUNCATE privacy_workflow_events,privacy_workflow_records,newsletter_subscriptions,contacts,admin_settings,admin_users,audit_logs CASCADE;INSERT INTO admin_users(id,email,google_id,role,is_active) VALUES('owner','owner@example.test','123','super_admin','true');`);});
after(async()=>{await client?.close();});
test('new request is pending; a legacy flag and readiness never create a confirmed choice',async()=>{
 await pending();const c=await consent();assert.equal(c.data.state,'pending');assert.equal((await query('SELECT consent_given FROM contacts'))[0].consent_given,'false');assert.equal((await jobs()).length,1);assert.equal((await jobs())[0].data.state,'pending_approval');
});
test('current notice, fresh confirmation and withdrawal are ordered; an old link cannot revive a choice',async()=>{
 const p=await pending();assert.equal((await store.confirm(p.challenge,p.token)).confirmed,true);assert.equal((await store.confirm(p.challenge,p.token)).replayed,true);
 const c=await consent();await database.transaction(async(tx:any)=>{await recordWorkflowWithdrawal(tx,c.subject_id,clock);await tx.execute("UPDATE contacts SET consent_given='false'");});
 await assert.rejects(store.confirm(p.challenge,p.token));assert.equal((await consent()).data.state,'withdrawn');
 const next=randomUUID();await store.requestSubscription({email:'person@example.test',noticeId:p.noticeId,mutationId:next});await assert.rejects(store.confirm(p.challenge,p.token));await store.confirm(next,confirmationToken(next,key));
 assert.equal((await consent()).data.state,'confirmed');assert.deepEqual((await query("SELECT action FROM privacy_workflow_events WHERE record_id=$1 ORDER BY version",[c.id])).map(x=>x.action),['pending','confirmed','withdrawn','pending','confirmed']);
});
test('expired, incorrect and superseded-notice proofs never grant marketing',async()=>{
 const p=await pending();await assert.rejects(store.confirm(p.challenge,'A'.repeat(43)));await notice('2');await assert.rejects(store.confirm(p.challenge,p.token));clock=new Date(clock.getTime()+25*3600000);await assert.rejects(store.confirm(p.challenge,p.token));assert.equal((await consent()).data.state,'pending');
});
test('duplicate signup is not duplicate email work and changed mutation identity is refused',async()=>{
 const p=await pending();await store.requestSubscription({email:'person@example.test',noticeId:p.noticeId,mutationId:p.challenge});await store.requestSubscription({email:'person@example.test',noticeId:p.noticeId,mutationId:randomUUID()});assert.equal((await jobs()).length,1);
 await assert.rejects(store.requestSubscription({email:'another@example.test',noticeId:p.noticeId,mutationId:p.challenge}));assert.equal((await query('SELECT count(*)::int AS n FROM contacts'))[0].n,1);
});
test('notice versions are immutable and repeated publish cannot restore an old active notice',async()=>{
 const request={mutationId:randomUUID(),purpose:'marketing_updates',noticeVersion:'1',english:'Optional updates. You can leave at any time.',french:'Actualités facultatives. Désinscription à tout moment.',reviewRef:'review-one'};
 const first=await store.publishNotice(actor,request);await notice('2');assert.equal((await store.publishNotice(actor,request)).replayed,true);assert.notEqual((await store.publicNotice()).id,first.record.id);
 await assert.rejects(store.publishNotice(actor,{...request,mutationId:randomUUID(),english:'Changed wording cannot replace the preserved notice.'}));
});
test('history failure rolls back consent and queued mail together',async()=>{
 const id=await notice();await client.exec(`CREATE FUNCTION reject_test_history() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'synthetic'; END $$;CREATE TRIGGER reject_history BEFORE INSERT ON privacy_workflow_events FOR EACH ROW EXECUTE FUNCTION reject_test_history();`);
 await assert.rejects(store.requestSubscription({email:'person@example.test',noticeId:id,mutationId:randomUUID()}));assert.equal((await jobs()).length,0);assert.equal((await query('SELECT count(*)::int n FROM contacts'))[0].n,0);
});
test('case identity is source-scoped, not email-scoped; changed intake metadata is a conflict',async()=>{
 const first=await intake();assert.equal((await intake()).replayed,true);const second=await intake('request-two');assert.notEqual(first.caseId,second.caseId);await assert.rejects(store.intakeCase({mutationId:randomUUID(),source:'operator',sourceId:'request-one',receivedAt:clock.toISOString(),kind:'erasure'},actor));assert.equal((await row(first.caseId)).data.ownerId,'owner');assert.equal((await jobs()).length,2);
});
test('case resolution needs reviewed identity, outcome evidence and no hold',async()=>{
 const c=await intake();await assert.rejects(action(c.caseId,'resolve'));await action(c.caseId,'verify_identity',{receiptRef:'identity-receipt'});await action(c.caseId,'record_outcome',{receiptRef:'outcome-receipt'});await action(c.caseId,'hold');await assert.rejects(action(c.caseId,'resolve'));await action(c.caseId,'reopen');await action(c.caseId,'resolve');assert.equal((await row(c.caseId)).data.state,'resolved');
});
test('stale versions and inactive administrators cannot change cases or read records',async()=>{
 const c=await intake();await assert.rejects(store.caseAction(actor,c.caseId,{mutationId:randomUUID(),expectedVersion:0,action:'hold',reason:'stale request'}));await client.exec("UPDATE admin_users SET is_active='false'");await assert.rejects(store.detail(actor,c.caseId));await assert.rejects(store.list(actor,'case'));await assert.rejects(action(c.caseId,'hold'));
});
test('private confirmation stays with the subscriber and the separate receipt needs its own review',async()=>{
 await pending();const [job]=await jobs(),preview=await ops.preview(actor,job.id);assert.deepEqual(preview.envelope.cc,[]);
 assert.deepEqual(preview.envelope.to,['person@example.test']);
 assert.equal(preview.subscriberOnly,true);
 assert.doesNotMatch(JSON.stringify(preview),/challenge=|token=|confirm-subscription/);
 assert.equal(preview.delivery,'not_attempted');assert.equal(preview.approval,'not_approved');let sends=0;
 assert.equal((await ops.dispatch(job.id,async()=>{sends++;return{providerId:'receipt-one'};},true)).state,'held');
 await assert.rejects(ops.approve(actor,job.id,{expectedVersion:job.version,fingerprint:'0'.repeat(64),reviewRef:'review'}));
 await ops.approve(actor,job.id,{expectedVersion:job.version,fingerprint:preview.fingerprint,reviewRef:'exact-draft-review'});
 assert.equal((await ops.dispatch(job.id,async(draft,id)=>{sends++;assert.equal(id,'privacy:'+job.id);assert.deepEqual(draft.to,['person@example.test']);assert.deepEqual(draft.cc,[]);
 assert.match(draft.text,/Notice · 1/);
 assert.match(draft.text,/Receive optional Green Elephant learning updates/);
 assert.match(draft.text,/Recevez les actualités facultatives de Green Elephant/);
 assert.match(draft.text,/confirm-subscription[?]challenge=.+&token=/);
 assert.match(draft.html,/<a href="https:\/\/example.test\/api\/email\/confirm-subscription[?]challenge=.+&amp;token=[A-Za-z0-9_-]+">Review my choice/);return{providerId:'receipt-one'};},true)).state,'accepted');assert.equal(sends,1);assert.equal((await row(job.id)).data.delivery,'unverified');
 assert.equal((await ops.dispatch(job.id,async()=>{sends++;return{providerId:'duplicate'};},true)).state,'held');assert.equal(sends,1);
 const receipts=(await jobs()).filter(r=>r.data.kind==='confirmation_receipt');
 assert.equal(receipts.length,1);
 const receipt=receipts[0],trace=await ops.preview(actor,receipt.id);
 assert.deepEqual(trace.envelope.to,['email@estevepannetier.com']);
 assert.deepEqual(trace.envelope.cc,[]);
 assert.match(trace.envelope.text,/does not prove delivery or consent/);
 assert.doesNotMatch(JSON.stringify([receipt,trace]),/person@example|token=|challenge=|https?:|confirm-subscription/);
 assert.equal((await ops.dispatch(receipt.id,async()=>{sends++;throw Error('unexpected');},true)).state,'held');
 assert.equal(sends,1);
 assert.deepEqual(await ops.pendingIds(),[]);
});
test('unknown provider acceptance is retained and never blindly resubmitted',async()=>{
 await pending();const [job]=await jobs(),p=await ops.preview(actor,job.id);await ops.approve(actor,job.id,{expectedVersion:0,fingerprint:p.fingerprint,reviewRef:'review'});let calls=0;
 assert.equal((await ops.dispatch(job.id,async()=>{calls++;throw Error('timeout');},true)).state,'unknown');await ops.dispatch(job.id,async()=>{calls++;return{providerId:'unsafe-retry'};},true);assert.equal(calls,1);
 const trace=(await jobs()).find(r=>r.data.kind==='confirmation_receipt');
 assert.match((await ops.preview(actor,trace.id)).envelope.text,/could not confirm/);
});
test('provider receipt deduplication cannot downgrade a bounce to delivered',async()=>{
 await pending();const [job]=await jobs(),p=await ops.preview(actor,job.id);await ops.approve(actor,job.id,{expectedVersion:0,fingerprint:p.fingerprint,reviewRef:'review'});await ops.dispatch(job.id,async()=>({providerId:'receipt-one'}),true);
 await ops.recordDelivery('receipt-one','event-bounce','bounced');await ops.recordDelivery('receipt-one','event-bounce','bounced');await ops.recordDelivery('receipt-one','event-late','delivered');assert.equal((await row(job.id)).data.state,'bounced');assert.equal((await query("SELECT count(*)::int n FROM privacy_workflow_records WHERE kind='connector'"))[0].n,2);
});
test('processing recovery blocks optional sends and needs an explicit reviewed resume',async()=>{
 await pending();const [job]=await jobs(),p=await ops.preview(actor,job.id);await ops.approve(actor,job.id,{expectedVersion:0,fingerprint:p.fingerprint,reviewRef:'review'});await store.beginRecovery(actor,{mutationId:randomUUID(),reason:'restore rehearsal'});assert.equal((await ops.dispatch(job.id,async()=>{throw Error('must not call');},true)).state,'held');
 await assert.rejects(ops.finishRecovery(actor,{expectedVersion:0,reviewRef:'review'}));await ops.finishRecovery(actor,{expectedVersion:1,reviewRef:'reconciled against withdrawal receipts'});assert.equal((await ops.dispatch(job.id,async()=>({providerId:'after-reconciliation'}),true)).state,'accepted');
});
test('weekly digest is off by default; enabling it waits for the next weekly occurrence and deduplicates ticks',async()=>{
 await ops.tick();assert.equal((await jobs()).length,0);await store.saveNotifications(actor,{mutationId:randomUUID(),expectedVersion:0,weeklyEnabled:true,timeZone:'Europe/Helsinki',weekday:4,hour:8,minute:0,recipientRefs:['owner'],reviewRef:'reviewed weekly schedule'});await ops.tick();assert.equal((await jobs()).length,0);
 clock=new Date('2026-10-22T10:00:00Z');await ops.tick();await ops.tick();const all=await jobs();assert.equal(all.length,1);assert.equal(all[0].data.kind,'weekly_digest');assert.equal(all[0].data.state,'pending_approval');
});
test('retention dry run has no side effects and a changed record or hold invalidates the reviewed plan',async()=>{
 const c=await intake();await action(c.caseId,'verify_identity',{receiptRef:'identity'});await action(c.caseId,'record_outcome',{receiptRef:'fulfilled'});await action(c.caseId,'resolve');const policy=await store.saveRetention(actor,{mutationId:randomUUID(),expectedVersion:0,scope:'closed_case_links',days:5,purpose:'synthetic metadata cleanup',reviewRef:'synthetic owner policy'});clock=new Date('2026-10-25T10:00:00Z');const plan=await ops.retentionPlan(actor,policy.record.id);assert.equal(plan.selected.length,1);assert.equal((await row(c.caseId)).data.state,'resolved');await action(c.caseId,'hold');await assert.rejects(ops.applyRetention(actor,plan.digest,'reviewed dry run'));assert.equal((await row(c.caseId)).data.hold,true);
});
test('approved retention only redacts its named metadata; providers and backups remain explicit outstanding work',async()=>{
 const c=await intake();await action(c.caseId,'verify_identity',{receiptRef:'identity'});await action(c.caseId,'record_outcome',{receiptRef:'fulfilled'});await action(c.caseId,'resolve');const policy=await store.saveRetention(actor,{mutationId:randomUUID(),expectedVersion:0,scope:'closed_case_links',days:5,purpose:'synthetic metadata cleanup',reviewRef:'synthetic owner policy'});clock=new Date('2026-10-25T10:00:00Z');const plan=await ops.retentionPlan(actor,policy.record.id);assert.deepEqual(await ops.applyRetention(actor,plan.digest,'reviewed dry run'),{applied:1,providers:'not_processed',backups:'not_processed'});assert.equal((await row(c.caseId)).subject_id,null);assert.equal((await row(c.caseId)).data.state,'redacted');await assert.rejects(ops.applyRetention(actor,plan.digest,'same plan cannot repeat'));
});
test('calendar review targets clamp month ends without claiming a legal deadline',()=>{
 assert.equal(monthReviewTarget(new Date('2026-01-31T12:00:00Z')).toISOString(),'2026-02-28T12:00:00.000Z');
 const c={timeZone:'Europe/Helsinki',weekday:0,hour:3,minute:30};assert.equal(weeklyOccurrence(new Date('2026-10-25T00:45:00Z'),c),weeklyOccurrence(new Date('2026-10-25T01:45:00Z'),c));
});

test('permission gate checks current notice, withdrawal and exact recipient immediately before submission',async()=>{
 const p=await pending(),gate=createMarketingPermissionGate(database);let sent=0;const send=async()=>{sent++;return'receipt';};const c=await consent();assert.equal((await gate(c.subject_id,'person@example.test',send)).allowed,false);await store.confirm(p.challenge,p.token);assert.equal((await gate(c.subject_id,'other@example.test',send)).allowed,false);assert.equal((await gate(c.subject_id,'person@example.test',send)).allowed,true);await database.transaction((tx:any)=>recordWorkflowWithdrawal(tx,c.subject_id,clock));assert.equal((await gate(c.subject_id,'person@example.test',send)).allowed,false);assert.equal(sent,1);
});
test('signed negative choice records refusal without creating a grant or letting the old positive link replay',async()=>{const p=await pending();await store.refuse(p.challenge,p.token);assert.equal((await consent()).data.state,'refused');await assert.rejects(store.confirm(p.challenge,p.token));assert.equal((await query('SELECT consent_given FROM contacts'))[0].consent_given,'false');});

const lookup = (email = 'person@example.test') => readOwnerHistory(database, actor, email);
const display = (result: Awaited<ReturnType<typeof lookup>>) => renderToStaticMarkup(createElement(ChoiceEvidence, { result }));
const older = async () => {
  await client.exec(`INSERT INTO contacts(id,email,consent_given,consent_text,source)
    VALUES('prior',' Person@Example.test ','true','older wording','newsletter')`);
};
async function storedEvidence() {
  const snapshot = [];
  for (const table of ['contacts', 'admin_settings', 'admin_users', 'privacy_preference_events',
    'privacy_workflow_records', 'privacy_workflow_events']) {
    snapshot.push(await query('SELECT * FROM ' + table + ' ORDER BY 1'));
  }
  return snapshot;
}

test('exact lookup separates unknown, old contact and ambiguous matches and never substitutes creation time', async () => {
  assert.deepEqual(await lookup(), { match: 'none' });
  await older();
  const result = await lookup(' PERSON@example.test ');
  assert.deepEqual(result, { match: 'one', suppressed: false, ledgerWithdrawalAt: null, currentNoticeVersion: null,
    history: [], incomplete: false });
  assert.match(display(result), /older contact/);
  assert.equal((display(result).match(/Not recorded here/g) || []).length, 2);
  assert.doesNotMatch(display(result), /<time/);
  await client.exec("INSERT INTO contacts(email,consent_given,consent_text,source) VALUES('person@example.test','false','other','quiz')");
  assert.deepEqual(await lookup(), { match: 'ambiguous' });
  const logs = await query('SELECT details FROM audit_logs');
  assert.equal(logs.length, 3);
  assert.deepEqual(logs[1].details, { actorId: actor.id, returnedRows: 1 });
  assert.doesNotMatch(JSON.stringify(logs), /person@|prior|older wording/i);
});

test('suppression alone never invents a date and a separate ledger entry survives with workflows off', async () => {
  await older();
  await query("INSERT INTO admin_settings(key,value) VALUES ($1,'{}')", [operationKey('marketing-suppressed', 'prior')]);
  const blocked = await lookup();
  assert.equal(blocked.match, 'one');
  assert.equal(blocked.suppressed, true);
  assert.doesNotMatch(display(blocked), /<time/);
  await query(`INSERT INTO privacy_preference_events(contact_id,subject_key,purpose,action,source,interface_version,recorded_at)
    VALUES ('prior',$1,'marketing_updates','withdrawn','email_preferences','email-unsubscribe-v1','2026-03-15 19:11:12+00')`,
    [operationKey('marketing-withdrawal', 'prior')]);
  const before = await storedEvidence();
  const result = await lookup();
  assert.equal(result.match, 'one');
  assert.equal(result.ledgerWithdrawalAt, '2026-03-15T19:11:12.000Z');
  assert.deepEqual(result.history, []);
  assert.match(display(result), /15 Mar 2026.*21:11:12/);
  assert.match(display(result), /Marketing is blocked/);
  assert.match(display(result), /See the separate unsubscribe log below/);
  assert.deepEqual(await storedEvidence(), before);
});

test('two fictional cycles retain both dated decisions, the original notice and a separate first withdrawal', async () => {
  const p = await pending();
  await store.confirm(p.challenge, p.token);
  const c = await consent();
  const stop = async () => database.transaction(async (tx: any) => {
    await recordWorkflowWithdrawal(tx, c.subject_id, clock);
    await tx.execute("UPDATE contacts SET consent_given='false'");
  });
  await stop();
  await query(`INSERT INTO privacy_preference_events(contact_id,subject_key,purpose,action,source,interface_version,recorded_at)
    VALUES ($1,$2,'marketing_updates','withdrawn','email_preferences','email-unsubscribe-v1','2026-10-15 10:03:00+00')`,
    [c.subject_id, operationKey('marketing-withdrawal', c.subject_id)]);
  const second = await notice('2'), challenge = randomUUID();
  await store.requestSubscription({ email:'person@example.test', noticeId:second, mutationId:challenge });
  await store.confirm(challenge, confirmationToken(challenge,key));
  await stop();
  await stop();
  // Give the synthetic events distinct, known instants, independent of machine time.
  await query("UPDATE privacy_workflow_events SET recorded_at = '2026-10-15 10:00:00+00'::timestamptz + version * interval '1 minute' WHERE record_id=$1", [c.id]);
  await notice('3');
  await intake('unrelated-case');
  const before = await storedEvidence();
  const result = await lookup();
  assert.equal(result.match, 'one');
  assert.deepEqual(result.history.map(x => [x.action, x.recordedAt, x.noticeVersion]), [
    ['withdrawn','2026-10-15T10:06:00.000Z','2'], ['confirmed','2026-10-15T10:05:00.000Z','2'],
    ['pending','2026-10-15T10:04:00.000Z','2'], ['withdrawn','2026-10-15T10:03:00.000Z','1'],
    ['confirmed','2026-10-15T10:02:00.000Z','1'], ['pending','2026-10-15T10:01:00.000Z','1'],
  ]);
  assert.equal(result.currentNoticeVersion, '3');
  assert.equal(result.ledgerWithdrawalAt, '2026-10-15T10:03:00.000Z');
  assert.equal(result.incomplete, false);
  assert.equal(result.history[1].source, 'email_address_confirmation');
  assert.equal(result.history[0].source, 'signed_preference_link');
  assert.doesNotMatch(JSON.stringify(result), /mutation|challenge|requestDigest|actorId|subjectId|contactId|@|unrelated-case|recordId|noticeId/i);
  const html = display(result);
  assert.match(html, /Last confirmation in this history.*13:05:00.*Last withdrawal in this history.*13:06:00/);
  assert.match(html, /Separate unsubscribe log.*13:03:00/);
  assert.deepEqual(await storedEvidence(), before);
});

test('a confirmation with conflicting source, choice or notice cannot supply a confirmation date', async () => {
  const p = await pending();
  await store.confirm(p.challenge, p.token);
  const valid = await lookup();
  assert.equal(valid.match, 'one');
  assert.equal(valid.history[0].action, 'confirmed');
  const [{ evidence }] = await query("SELECT evidence FROM privacy_workflow_events WHERE action='confirmed'");
  for (const change of [{ source: 'website' }, { state: 'refused' }, { state: null },
                        { noticeVersion: 'wrong' }, { noticeId: null, noticeVersion: null }]) {
    await query("UPDATE privacy_workflow_events SET evidence = $1::jsonb WHERE action='confirmed'",
      [JSON.stringify({ ...evidence, ...change })]);
    const result = await lookup();
    assert.equal(result.match, 'one');
    assert.equal(result.incomplete, true);
    assert.equal(result.history[0].recordedAt, valid.history[0].recordedAt);
    assert.equal(result.history[0].action, 'unverified');
    assert.match(display(result), /Choice needs review/);
    assert.doesNotMatch(display(result), /Consent confirmed/);
  }
});

test('a refusal stays distinct and contact, subject or notice conflicts cannot silently attach another record', async () => {
  const p = await pending();
  await store.refuse(p.challenge,p.token);
  const result = await lookup();
  assert.equal(result.match, 'one');
  assert.equal(result.history[0].action, 'refused');
  assert.equal(result.ledgerWithdrawalAt, null);
  assert.equal((display(result).match(/Not recorded here/g) || []).length, 2);
  await client.exec(`UPDATE privacy_workflow_events SET evidence = evidence || '{"noticeVersion":"different"}' WHERE action='refused'`);
  const mismatch = await lookup();
  assert.equal(mismatch.match, 'one');
  assert.equal(mismatch.incomplete, true);
  assert.equal(mismatch.history[0].noticeVersion, null);
  await client.exec("UPDATE privacy_workflow_records SET scope_key='other' WHERE kind='consent'");
  assert.deepEqual(await lookup(), { match:'ambiguous' });
});

test('audit failure and disabled operator both prevent results', async () => {
  await older();
  await client.exec("UPDATE admin_users SET is_active='false'");
  await assert.rejects(lookup());
  await client.exec("UPDATE admin_users SET is_active='true'; ALTER TABLE audit_logs ADD CONSTRAINT block_history_read CHECK (action_type <> 'privacy_owner_history_read')");
  try { await assert.rejects(lookup()); } finally { await client.exec("ALTER TABLE audit_logs DROP CONSTRAINT block_history_read"); }
  assert.equal((await query("SELECT * FROM audit_logs")).length,0);
});

test('long histories have a visible limit, never return extra evidence and never guess a missing version', async () => {
  await pending();
  const c = await consent();
  await query(`INSERT INTO privacy_workflow_events (record_id,mutation_id,request_digest,version,action,actor_id,evidence)
    SELECT $1,gen_random_uuid(),'fixture-only',i,'pending','subject:request','{"source":"private-unknown","noticeId":"unknown","token":"do-not-return"}'::jsonb
    FROM generate_series(2,101) i`, [c.id]);
  await query("UPDATE privacy_workflow_records SET version=101 WHERE id=$1",[c.id]);
  const result = await lookup();
  assert.equal(result.match,'one');
  assert.equal(result.incomplete,true);
  assert.equal(result.history.length,100);
  assert.ok(result.history.every(x => x.noticeVersion === null && x.source === null));
  assert.doesNotMatch(JSON.stringify(result), /private-unknown|do-not-return|fixture-only/);
  assert.match(display(result), /History is incomplete/);
});

test('conflicting settings close both optional paths and a real fixture withdrawal still suppresses once', async () => {
  await older();
  const env = { ADMIN_OWNER_PASSKEY_ENABLED:'true', PRIVACY_OWNER_HISTORY_ENABLED:'true', PRIVACY_WORKFLOWS_ENABLED:'true' };
  const withdraw = createDatabaseWithdrawal(database, () => privacyMode(env) === 'workflows', () => clock);
  assert.equal(privacyMode(env), 'off');
  assert.equal(await withdraw('prior'), 'recorded');
  env.PRIVACY_WORKFLOWS_ENABLED = 'false';
  assert.equal(privacyMode(env), 'owner_history');
  clock = new Date(clock.getTime() + 60_000);
  assert.equal(await withdraw('prior'), 'already_recorded');
  assert.equal((await query('SELECT consent_given FROM contacts'))[0].consent_given, 'false');
  assert.equal((await query('SELECT * FROM privacy_workflow_records')).length, 0);
  assert.equal((await query('SELECT * FROM privacy_preference_events')).length, 1);
  const result = await lookup();
  assert.equal(result.match, 'one');
  assert.equal(result.ledgerWithdrawalAt, '2026-10-15T10:00:00.000Z');
  assert.equal(result.suppressed, true);
  assert.deepEqual(result.history, []);
});

test('the original full workflow still writes dates that owner mode can read without resending or re-enrolling', async () => {
  const started = Date.now();
  const p = await pending();
  await store.confirm(p.challenge, p.token);
  const { subject_id } = await consent();
  const env = { PRIVACY_WORKFLOWS_ENABLED: 'true' };
  const withdraw = createDatabaseWithdrawal(database, () => privacyMode(env) === 'workflows');
  assert.equal(await withdraw(subject_id), 'recorded');
  const before = await storedEvidence();
  const result = await lookup();
  assert.equal(result.match, 'one');
  assert.deepEqual(result.history.map(x => x.action), ['withdrawn', 'confirmed', 'pending']);
  const [stop, yes] = result.history;
  assert.ok(started <= Date.parse(yes.recordedAt) && Date.parse(yes.recordedAt) <= Date.parse(stop.recordedAt));
  assert.ok(Date.parse(stop.recordedAt) <= Date.now() + 1000);
  assert.ok(result.ledgerWithdrawalAt);
  assert.ok(result.suppressed);
  assert.deepEqual(await storedEvidence(), before);
});

test('a later unverified request preserves each effective choice and only private confirmation reopens both saved variants', async () => {
 const first = await pending();
 const {contactId} = await store.confirm(first.challenge,first.token);
 const gate = createMarketingPermissionGate(database);
 // These immutable fixtures stand for rows already assigned to A and B.
 const saved = [{variant:'A',contactId},{variant:'B',contactId}];
 const check = async (allowed:boolean) => {
  for (const recipient of saved) {
   const result = await gate(recipient.contactId,'person@example.test',async()=> 'fixture transport');
   assert.equal(result.allowed,allowed,recipient.variant);
  }
 };
 await check(true);
 const second = await notice('second');
 const next = randomUUID();
 await store.requestSubscription({email:'person@example.test',noticeId:second,mutationId:next});
 assert.equal((await consent()).data.state,'confirmed');
 assert.equal((await consent()).data.noticeId,first.noticeId);
 await check(false); // The earlier permission cannot authorize the new wording.
 await store.confirm(next,confirmationToken(next,key));
 const stop = createDatabaseWithdrawal(database,()=>true,()=>clock);
 await stop(contactId);
 const fresh = randomUUID();
 await store.requestSubscription({email:'person@example.test',noticeId:second,mutationId:fresh});
 assert.equal((await consent()).data.state,'withdrawn');
 await assert.rejects(store.confirm(next,confirmationToken(next,key)));
 await check(false);
 await store.confirm(fresh,confirmationToken(fresh,key));
 await check(true);
 const result = await lookup();
 assert.equal(result.match,'one');
 assert.deepEqual(result.history.map(x=>x.action),['confirmed','pending','withdrawn','confirmed','pending','confirmed','pending']);
 assert.equal(result.history[2].source,'signed_preference_link');
 assert.equal(result.history[2].noticeVersion,'second');
 assert.ok(result.history.every(x=>Number.isFinite(Date.parse(x.recordedAt))));
 assert.equal((await query('SELECT 1 FROM newsletter_subscriptions')).length,1);
});
test('changing the mailbox or using a challenge issued before subscriber-only delivery prevents confirmation',async()=>{
 const initial=await pending();
 await query("UPDATE contacts SET email='another@example.test'");
 const [job]=await jobs();
 await assert.rejects(ops.preview(actor,job.id));
 await assert.rejects(store.confirm(initial.challenge,initial.token));
 await query("UPDATE contacts SET email='person@example.test'");
 await query("UPDATE privacy_workflow_records SET data=data-'challengeMailboxDigest' WHERE kind='consent'");
 await assert.rejects(ops.preview(actor,job.id));
 await assert.rejects(store.confirm(initial.challenge,initial.token));
 const fresh=randomUUID();
 await store.requestSubscription({email:'person@example.test',noticeId:initial.noticeId,mutationId:fresh});
 await store.confirm(fresh,confirmationToken(fresh,key));
 assert.equal((await consent()).data.state,'confirmed');
});
test('a repeated stop in owner-only mode invalidates an outstanding request without creating another ledger entry',async()=>{
 const p=await pending();
 const {contactId}=await store.confirm(p.challenge,p.token);
 const stop=createDatabaseWithdrawal(database,()=>false,()=>clock);
 await stop(contactId);
 const next=randomUUID();
 await store.requestSubscription({email:'person@example.test',noticeId:p.noticeId,mutationId:next});
 await stop(contactId);
 await assert.rejects(store.confirm(next,confirmationToken(next,key)));
 assert.equal((await query('SELECT 1 FROM privacy_preference_events')).length,1);
 assert.equal((await query('SELECT consent_given FROM contacts'))[0].consent_given,'false');
});

test('legacy casing and spaces reuse the existing contact and its withdrawal, and duplicate matches receive nothing',async()=>{
 const p = await pending();
 const {contactId} = await store.confirm(p.challenge,p.token);
 await createDatabaseWithdrawal(database,()=>true,()=>clock)(contactId);
 await query("UPDATE contacts SET email='  Person@Example.Test ' WHERE id=$1",[contactId]);
 const fresh=randomUUID();
 const request = (id:string) => store.requestSubscription({email:'person@example.test',noticeId:p.noticeId,mutationId:id});
 await request(fresh);
 assert.equal((await query('SELECT 1 FROM contacts')).length,1);
 const current = await consent();
 assert.equal(current.subject_id,contactId);
 assert.equal(current.data.state,'withdrawn');
 const job = (await jobs()).find(r=>r.data.challengeId===fresh);
 assert.deepEqual((await ops.preview(actor,job.id)).envelope.to,['person@example.test']);
 const block = await lookup();
 assert.equal(block.match,'one');
 assert.equal(block.suppressed,true);
 await query("INSERT INTO contacts(email,consent_given,consent_text,source) VALUES('PERSON@example.test','false','legacy','newsletter')");
 const beforeEvidence = await storedEvidence();
 await request(randomUUID());
 await assert.rejects(ops.preview(actor,job.id));
 await assert.rejects(store.confirm(fresh,confirmationToken(fresh,key)));
 assert.deepEqual(await storedEvidence(),beforeEvidence);
 assert.equal((await lookup()).match,'ambiguous');
});

test('obsolete previously approved mail is cancelled and later approvals remain dispatchable',async()=>{
 const p=await pending();
 const [first]=await jobs();
 const approval=await ops.preview(actor,first.id);
 await ops.approve(actor,first.id,{expectedVersion:first.version,fingerprint:approval.fingerprint,reviewRef:'fictional operator review'});
 await notice('second');
 let deliveries=0;
 const result=await ops.dispatch(first.id,async()=>{deliveries++;return{providerId:'unexpected'};},true);
 assert.equal(result.state,'held');
 assert.equal(deliveries,0);
 assert.equal((await row(first.id)).data.state,'cancelled');
 assert.deepEqual(await ops.pendingIds(),[]);
 await assert.rejects(store.confirm(p.challenge,p.token));
});

test('a later contact address change cannot transfer confirmed marketing permission to a new mailbox',async()=>{
 const p=await pending();
 const {contactId}=await store.confirm(p.challenge,p.token);
 const gate=createMarketingPermissionGate(database);
 await query("UPDATE contacts SET email='  Person@Example.Test ' WHERE id=$1",[contactId]);
 assert.equal((await gate(contactId,'person@example.test',async()=> 'fixture')).allowed,true);
 await query("UPDATE contacts SET email='new@example.test' WHERE id=$1",[contactId]);
 const check=()=>gate(contactId,'new@example.test',async()=> 'fixture');
 assert.equal((await check()).allowed,false);
 const fresh=randomUUID();
 await store.requestSubscription({email:'new@example.test',noticeId:p.noticeId,mutationId:fresh});
 assert.equal((await check()).allowed,false);
 await store.confirm(fresh,confirmationToken(fresh,key));
 assert.equal((await check()).allowed,true);
});

const pilotInbox = 'rehearsal@example.test';
async function pilotContact(email=pilotInbox,id='pilot') {
 await client.query("INSERT INTO contacts(id,email,consent_given,consent_text,source) VALUES($1,$2,'false','legacy evidence','existing')",[id,email]);
}
async function pilotNotice() {
 const published=await store.publishNotice(actor,{...pilotMarketingNotice,mutationId:randomUUID(),reviewRef:'fictional pilot wording review'},pilotInbox);
 return published.record.id;
}
async function pilotRequest(noticeId:string) {
 const challenge=randomUUID();
 await store.requestSubscription({email:pilotInbox,noticeId,mutationId:challenge},pilotInbox);
 return {challenge,token:confirmationToken(challenge,key)};
}

test('rehearsal notice, consent proof and campaign holds remain isolated across opt-in, withdrawal and opting back in',async()=>{
 const global=await notice('ordinary');
 const pilot=await pilotNotice();
 assert.equal((await store.publicNotice()).id,global);
 assert.equal((await store.publicNotice(pilotInbox)).id,pilot);
 await assert.rejects(store.publicNotice('different@example.test'));
 await assert.rejects(store.publishNotice(actor,{...pilotMarketingNotice,english:'Offer a different marketing scope.',mutationId:randomUUID(),reviewRef:'fictional review'},pilotInbox));
 await assert.rejects(pilotRequest(pilot)); // This rehearsal never creates a new contact.
 await pilotContact();
 await pilotContact('other@example.test','other');
 const outside={noticeId:pilot,mutationId:randomUUID(),email:'other@example.test'};
 await assert.rejects(store.requestSubscription(outside,pilotInbox));
 await assert.rejects(store.requestSubscription({...outside,email:pilotInbox}));
 await assert.rejects(store.requestSubscription({...outside,email:pilotInbox,noticeId:global},pilotInbox));
 const first=await pilotRequest(pilot);
 await assert.rejects(store.refuse(first.challenge,first.token));
 await assert.rejects(store.confirm(first.challenge,first.token,'other@example.test'));
 await assert.rejects(store.confirm(first.challenge,first.token));
 await store.confirm(first.challenge,first.token,pilotInbox);
 assert.equal((await store.confirm(first.challenge,first.token,pilotInbox)).replayed,true);
 assert.equal((await query("SELECT consent_given FROM contacts WHERE id='pilot'"))[0].consent_given,'false');
 assert.equal((await query('SELECT * FROM newsletter_subscriptions')).length,0);
 const stop=createDatabaseWithdrawal(database,()=>false,()=>clock,()=>pilotInbox);
 await stop('other'); // The ordinary signed unsubscribe ledger still works for everybody.
 assert.equal((await query("SELECT * FROM privacy_workflow_records WHERE subject_id='other'")).length,0);
 assert.equal((await query("SELECT * FROM privacy_preference_events WHERE contact_id='other'")).length,1);
 await stop('pilot');
 await assert.rejects(store.confirm(first.challenge,first.token,pilotInbox));
 const second=await pilotRequest(pilot);
 await store.confirm(second.challenge,second.token,pilotInbox);
 const history=await readOwnerHistory(database,actor,pilotInbox);
 assert.equal(history.match,'one');
 if(history.match!=='one')throw Error('Missing fixture history');
 assert.deepEqual(history.history.map(x=>x.action),['confirmed','pending','withdrawn','confirmed','pending']);
 assert.ok(history.history.every(x=>x.rehearsal && x.noticeVersion===pilotMarketingNotice.noticeVersion && Date.parse(x.recordedAt)));
 const gate=createMarketingPermissionGate(database);
 for(const variant of ['A','B']) assert.equal((await gate('pilot',pilotInbox,async()=>assert.fail(variant))).allowed,false);
 // Even a later real opt-in and global feature switch cannot silently remove the rehearsal hold.
 const real=randomUUID();
 await store.requestSubscription({email:pilotInbox,noticeId:global,mutationId:real});
 await store.confirm(real,confirmationToken(real,key));
 assert.equal((await query("SELECT consent_given FROM contacts WHERE id='pilot'"))[0].consent_given,'true');
 assert.equal((await gate('pilot',pilotInbox,async()=>assert.fail('silent inclusion'))).allowed,false);
});

test('one-inbox mail can send only the latest scoped confirmation and linked receipt to that mailbox',async()=>{
 await pilotContact();
 const broader=await pending();
 const [old]=await jobs();
 const id=await pilotNotice();
 const initial=await pilotRequest(id);
 const receive=createPrivacyOperations(database,{ownerEmail:()=>actor.email,mailConfiguration:async()=>({...mail,traceCc:[]}),now:()=>clock});
 const list=()=>receive.pilotJobs(actor,pilotInbox);
 const [message]=await list();
 assert.equal(message.kind,'confirmation');
 assert.equal((await list()).length,1);
 await assert.rejects(receive.preview(actor,old.id,pilotInbox));
 await assert.rejects(receive.preview(actor,message.id));
 await assert.rejects(receive.preview(actor,message.id,'other@example.test'));
 await assert.rejects(store.refuse(broader.challenge,broader.token,pilotInbox));
 const checkSend=async(jobId:string,receipt:boolean)=>{
  const review=await receive.preview(actor,jobId,pilotInbox);
  assert.doesNotMatch(JSON.stringify(review.envelope),/token=|confirm-subscription\?/);
  await receive.approve(actor,jobId,{expectedVersion:review.version,fingerprint:review.fingerprint,reviewRef:'fixture approval'},pilotInbox);
  assert.ok(!(await receive.pendingIds()).includes(jobId));
  await assert.rejects(receive.dispatch(jobId,async()=>{throw Error('unscoped send');},true));
  let called=0;
  const result=await receive.dispatch(jobId,async msg=>{
   called++;
   assert.deepEqual(msg.to,[pilotInbox]);assert.deepEqual(msg.cc,[]);
   assert.match(msg.subject,/test/i);assert.match(msg.text,/One-inbox rehearsal/);assert.match(msg.text,/Test avec une seule adresse/);
   if(receipt)assert.doesNotMatch(msg.text+msg.html,/token=|confirm-subscription|https?:\/\//);
   else assert.ok(msg.text.includes(initial.token));
   return {providerId:receipt?'offline_receipt':'offline_confirmation'};
  },true,pilotInbox);
  assert.equal(result.state,'accepted');
  assert.equal(called,1);
 };
 await checkSend(message.id,false);
 const receipt=(await list()).find(job=>job.kind==='confirmation_receipt')!;
 await checkSend(receipt.id,true);
 await store.refuse(initial.challenge,initial.token,pilotInbox);
 const fresh=await pilotRequest(id);
 assert.ok(fresh.challenge!==initial.challenge);
 assert.equal((await list()).length,1);
 await assert.rejects(receive.preview(actor,receipt.id,pilotInbox));
 await assert.rejects(receive.dispatch(message.id,async()=>{throw Error('obsolete scoped send');},true,pilotInbox));
 // A changed or ambiguous mailbox cannot use the proof or reveal the job.
 await pilotContact(' Rehearsal@Example.test ','duplicate');
 await assert.rejects(receive.pilotJobs(actor,pilotInbox));
 await assert.rejects(store.confirm(fresh.challenge,fresh.token,pilotInbox));
 await assert.rejects(pilotRequest(id));
 await client.query("UPDATE contacts SET email='changed@example.test' WHERE id='pilot'");
 assert.deepEqual(await list(),[]);
 await assert.rejects(store.confirm(fresh.challenge,fresh.token,pilotInbox));
});
