import { createHash,createHmac,randomUUID,timingSafeEqual } from 'node:crypto';
import { and,asc,desc,eq,sql } from 'drizzle-orm';
import type { db } from './db';
import { privacyWorkflowRecords as records,privacyWorkflowEvents as events,contacts,adminSettings,adminUsers,auditLogs,newsletterSubscriptions } from '@shared/schema';
import { caseIntake,caseAction,noticeInput,notificationSettings,retentionInput,monthReviewTarget,type PrivacyKind } from '@shared/privacy-workflows';
import type { PrivacyAdminIdentity } from './privacy-admin-access';
import { operationKey,normalizeEmail } from './delivery-security';
import { pilotMarketingNotice } from '../shared/pilot-marketing-notice';
import { canonicalJson } from './typeform-content';
export class PrivacyWorkflowError extends Error {constructor(public code:'conflict'|'not_found'|'invalid'|'unavailable'|'access_required'){super('privacy_'+code);}}
export const privacyHash=(x:unknown)=>createHash('sha256').update(canonicalJson(x)).digest('hex');
export function pilotMailbox(inbox?:string):string | null {
 return inbox === undefined ? null : privacyHash(normalizeEmail(inbox));
}
export function noticePointer(pilot:string|null) {
 return pilot ? 'pilot-notice:'+pilot : 'notice:marketing_updates';
}
type Database=Pick<typeof db,'transaction'>;
type Tx=Parameters<Parameters<Database['transaction']>[0]>[0];
type Row=typeof records.$inferSelect;
const view=(r:Row)=>{
 const data={...r.data};
 if(r.kind==='consent'||r.kind==='attention'){
  delete data.challengeId;
  delete data.challengeHash;
  delete data.previousChallenge;
  delete data.challengeMailboxDigest;
  delete data.confirmedMailboxDigest;
  delete data.challengeSuppression;
  delete data.pilotRequestId;
  delete data.pilotMailbox;
 }
 return {...r,data,updatedAt:r.updatedAt.toISOString()};
};
const requireKey=(key:Buffer|undefined)=>{if(!key||key.length<32)throw new PrivacyWorkflowError('unavailable');return key;};
export const confirmationToken=(challenge:string,key:Buffer)=>createHmac('sha256',requireKey(key)).update('privacy-confirmation-v2:'+challenge).digest('base64url');
const same=(a:string,b:string)=>a.length===b.length&&timingSafeEqual(Buffer.from(a),Buffer.from(b));
export async function consentSuppression(tx:Tx,id:string) {
  const [block] = await tx.select({value:adminSettings.value}).from(adminSettings)
   .where(eq(adminSettings.key,operationKey('marketing-suppressed',id)));
  return block ? privacyHash(block.value) : null;
 }
export async function recordWorkflowWithdrawal(tx:Tx,contactId:string,now:Date) {
 const scope=operationKey('privacy-consent',contactId);
 await tx.insert(records).values({kind:'consent',scopeKey:scope,subjectId:contactId,data:{},version:0}).onConflictDoNothing();
 const [row]=await tx.select().from(records).where(and(eq(records.kind,'consent'),eq(records.scopeKey,scope))).for('update');
 if(row.data.state==='withdrawn'&&!row.data.challengeId)return;
 const version=row.version+1;
 const pilot = row.data.pilotMailbox ? {pilotMailbox:row.data.pilotMailbox,pilotRequestId:row.data.pilotRequestId} : {};
 await tx.update(records).set({version,data:{...pilot,state:'withdrawn',purpose:'marketing_updates',noticeId:row.data.noticeId??null,noticeVersion:row.data.noticeVersion??null,withdrawnAt:now.toISOString()},updatedAt:now}).where(eq(records.id,row.id));
 await tx.insert(events).values({recordId:row.id,mutationId:randomUUID(),requestDigest:privacyHash({id:row.id,version,action:'withdrawn'}),version,action:'withdrawn',actorId:'subject:preference-link',evidence:{...(row.data.pilotMailbox?{rehearsal:true}:{}),purpose:'marketing_updates',noticeId:row.data.noticeId??null,noticeVersion:row.data.noticeVersion??null,source:'signed_preference_link'}});
}
export function createPrivacyWorkflowStore(database:Database,options:{ownerEmail():string|undefined;confirmationKey?():Buffer|undefined;now?():Date}) {
 const now=()=>options.now?.()??new Date();
 async function actor(tx:Tx,a:PrivacyAdminIdentity) {
  const [u]=await tx.select().from(adminUsers).where(eq(adminUsers.id,a.id)).for('share');
  if(!u||u.isActive!=='true'||u.googleId!==a.googleId||u.email!==a.email||u.role!==a.role||!['admin','super_admin'].includes(u.role))throw new PrivacyWorkflowError('access_required');
 }
 async function audit(tx:Tx,a:PrivacyAdminIdentity,action:string,count:number){await tx.insert(auditLogs).values({userEmail:a.email,actionType:'privacy_'+action,resource:'/admin/ropa',details:{actorId:a.id,returnedRows:count},ipAddress:null});}
 async function lock(tx:Tx,kind:PrivacyKind,scopeKey:string,subjectId?:string):Promise<Row>{
  await tx.insert(records).values({kind,scopeKey,subjectId:subjectId??null,data:{},version:0}).onConflictDoNothing();
  const [r]=await tx.select().from(records).where(and(eq(records.kind,kind),eq(records.scopeKey,scopeKey))).for('update');return r;
 }
 async function write(tx:Tx,row:Row,action:string,input:Record<string,any>,actorId:string,data:Record<string,unknown>,evidence:Record<string,unknown>={}){
  const digest=privacyHash({recordId:row.id,action,input,actorId});
  const [prior]=await tx.select().from(events).where(eq(events.mutationId,input.mutationId));
  if(prior){if(prior.recordId!==row.id||prior.requestDigest!==digest||prior.actorId!==actorId)throw new PrivacyWorkflowError('conflict');return{record:view(row),version:prior.version,replayed:true};}
  if(input.expectedVersion!==undefined&&input.expectedVersion!==row.version)throw new PrivacyWorkflowError('conflict');
  const version=row.version+1;
  const [saved]=await tx.update(records).set({data,version,updatedAt:now()}).where(eq(records.id,row.id)).returning();
  await tx.insert(events).values({recordId:row.id,mutationId:input.mutationId,requestDigest:digest,version,action,actorId,evidence});
  return{record:view(saved),version,replayed:false};
 }
 async function notice(tx:Tx,id:string){const [n]=await tx.select().from(records).where(and(eq(records.id,id),eq(records.kind,'notice')));if(!n||n.data.published!==true)throw new PrivacyWorkflowError('invalid');return n;}
 async function activeNotice(tx:Tx,id:string,pilot:string|null){const n=await notice(tx,id);const [p]=await tx.select().from(records).where(and(eq(records.kind,'configuration'),eq(records.scopeKey,noticePointer(pilot)))).for('share');if(p?.data.noticeId!==n.id||(n.data.pilotMailbox??null)!==pilot)throw new PrivacyWorkflowError('conflict');return n;}
 async function queue(tx:Tx,key:string,data:Record<string,unknown>){await tx.insert(records).values({kind:'attention',scopeKey:key,data:{...data,state:'pending_approval',attempts:0}}).onConflictDoNothing();}
 async function ownerId(tx:Tx){const email=options.ownerEmail()?.trim().toLowerCase();if(!email)return null;const [u]=await tx.select().from(adminUsers).where(eq(adminUsers.email,email));return u?.isActive==='true'&&u.googleId&&u.role==='super_admin'?u.id:null;}
 async function matchingContacts(tx:Tx,email:string) {
  return tx.select().from(contacts).where(sql`lower(btrim(${contacts.email})) = ${email}`)
   .orderBy(contacts.id).limit(2).for('update');
 }
 async function membership(tx:Tx,id:string) {
  const [member] = await tx.select({id:newsletterSubscriptions.id}).from(newsletterSubscriptions)
   .where(eq(newsletterSubscriptions.contactId,id)).limit(1);
  return member;
 }
 async function verifiedChallenge(tx:Tx,challenge:string,token:string,pilot:string|null) {
  const matches = await tx.select().from(records)
   .where(and(eq(records.kind,'consent'),sql`${records.data}->>'challengeId'=${challenge}`)).limit(2);
  if (matches.length !== 1 || !matches[0].subjectId) throw new PrivacyWorkflowError('invalid');
  const [hint] = await tx.select({email:contacts.email}).from(contacts).where(eq(contacts.id,matches[0].subjectId));
  if (!hint) throw new PrivacyWorkflowError('invalid');
  const matched = await matchingContacts(tx,normalizeEmail(hint.email));
  const contact = matched[0];
  if (matched.length !== 1 || contact.id !== matches[0].subjectId) throw new PrivacyWorkflowError('invalid');
  const r = await lock(tx,'consent',operationKey('privacy-consent',contact.id),contact.id);
  const block = await consentSuppression(tx,contact.id);
  if ((r.data.challengePilot ?? null) !== pilot || (pilot !== null && pilot !== privacyHash(normalizeEmail(contact.email))) ||
      r.id !== matches[0].id || r.data.challengeId !== challenge ||
      r.data.challengeMailboxDigest !== privacyHash(normalizeEmail(contact.email)) ||
      r.data.challengeSuppression !== block || typeof r.data.challengeHash !== 'string' ||
      !same(privacyHash(token),r.data.challengeHash) || !(Number(r.data.expiresAtMs) > now().getTime()))
   throw new PrivacyWorkflowError('invalid');
  return {contact,r,block};
 }
 return {
  async list(a:PrivacyAdminIdentity,kind:PrivacyKind,after?:string){return database.transaction(async tx=>{await actor(tx,a);const rows=await tx.select().from(records).where(and(eq(records.kind,kind),after?sql`${records.id}>${after}`:undefined)).orderBy(asc(records.id)).limit(26);await audit(tx,a,'list_'+kind,Math.min(rows.length,25));return{records:rows.slice(0,25).map(view),nextCursor:rows.length>25?rows[24].id:null};});},
  async detail(a:PrivacyAdminIdentity,id:string){return database.transaction(async tx=>{await actor(tx,a);const [r]=await tx.select().from(records).where(eq(records.id,id));if(!r)throw new PrivacyWorkflowError('not_found');const history=await tx.select().from(events).where(eq(events.recordId,id)).orderBy(desc(events.version)).limit(100);await audit(tx,a,'detail',1);return{record:view(r),history:history.map(h=>({...h,recordedAt:h.recordedAt.toISOString()})),historyTruncated:history.length===100};});},
  async lookup(a:PrivacyAdminIdentity,email:string){return database.transaction(async tx=>{await actor(tx,a);const [c]=await tx.select({id:contacts.id}).from(contacts).where(eq(contacts.email,normalizeEmail(email)));const rows=c?await tx.select().from(records).where(eq(records.subjectId,c.id)).orderBy(desc(records.updatedAt)).limit(100):[];await audit(tx,a,'subject_lookup',rows.length);return{subjectId:c?.id??null,records:rows.map(view),truncated:rows.length===100};});},
  async publishNotice(a:PrivacyAdminIdentity,value:unknown,inbox?:string){
   const input=noticeInput.parse(value), pilot=pilotMailbox(inbox);
   if(pilot && (input.noticeVersion!==pilotMarketingNotice.noticeVersion || input.english!==pilotMarketingNotice.english || input.french!==pilotMarketingNotice.french))
    throw new PrivacyWorkflowError('invalid');
   return database.transaction(async tx=>{
    await actor(tx,a);
    if(a.email.toLowerCase()!==options.ownerEmail()?.toLowerCase() || (pilot && a.role!=='super_admin'))throw new PrivacyWorkflowError('access_required');
    const ptr=await lock(tx,'configuration',noticePointer(pilot));
    const key=(pilot ? 'pilot:'+pilot+':' : '')+input.purpose+':'+input.noticeVersion;
    const r=await lock(tx,'notice',key);
    if(r.version>0){
     const [prior]=await tx.select().from(events).where(eq(events.mutationId,input.mutationId));
     if(!prior)throw new PrivacyWorkflowError('conflict');
    }
    const result=await write(tx,r,'notice_published',input,a.id,{
     purpose:input.purpose,noticeVersion:input.noticeVersion,english:input.english,french:input.french,
     reviewRef:input.reviewRef,published:true,publishedAt:now().toISOString(),...(pilot?{pilotMailbox:pilot}:{}),
    },{purpose:input.purpose,noticeVersion:input.noticeVersion,reviewRef:input.reviewRef,...(pilot?{rehearsal:true}:{})});
    if(!result.replayed) await tx.update(records).set({data:{noticeId:r.id},version:ptr.version+1,updatedAt:now()}).where(eq(records.id,ptr.id));
    await audit(tx,a,pilot?'pilot_notice_publish':'notice_publish',1);return result;
   });
  },
  async publicNotice(inbox?:string){
   const pilot=pilotMailbox(inbox);
   return database.transaction(async tx=>{
    const [p]=await tx.select().from(records).where(and(eq(records.kind,'configuration'),eq(records.scopeKey,noticePointer(pilot))));
    if(!p?.data.noticeId)throw new PrivacyWorkflowError('unavailable');
    const n=await activeNotice(tx,String(p.data.noticeId),pilot);
    return{id:n.id,purpose:n.data.purpose,version:n.data.noticeVersion,english:n.data.english,french:n.data.french};
   });
  },
  async requestSubscription(value:{email:string;name?:string;noticeId:string;mutationId:string},inbox?:string){
   const pilot=pilotMailbox(inbox);
   const key = requireKey(options.confirmationKey?.());
   const email = normalizeEmail(value.email);
   return database.transaction(async tx => {
    if(pilot && privacyHash(email)!==pilot)throw new PrivacyWorkflowError('invalid');
    const n = await activeNotice(tx,value.noticeId,pilot);
    // Historical contacts can have mixed-case addresses. Never create a second
    // person or attach a request to an ambiguous match.
    let matched = await matchingContacts(tx,email);
    if (pilot && matched.length !== 1) throw new PrivacyWorkflowError('conflict');
    if (!matched.length) {
     await tx.insert(contacts).values({email,name:value.name??null,consentGiven:'false',
      consentText:String(n.data.english),source:'newsletter'}).onConflictDoNothing();
     matched = await matchingContacts(tx,email);
    }
    if (matched.length !== 1) return;
    const c = matched[0];
    const r = await lock(tx,'consent',operationKey('privacy-consent',c.id),c.id);
    if(pilot && r.data.state==='confirmed' && r.data.pilotMailbox!==pilot) throw new PrivacyWorkflowError('conflict');
    const pilotFields = pilot ? {pilotMailbox:pilot,pilotRequestId:value.mutationId,challengePilot:pilot} : {challengePilot:null};
    const input = {noticeId:value.noticeId,mutationId:value.mutationId};
    const [prior] = await tx.select().from(events).where(eq(events.mutationId,value.mutationId));
    if (prior) {
     if (prior.recordId !== r.id || prior.requestDigest !== privacyHash({recordId:r.id,action:'pending',input,actorId:'subject:request'}))
      throw new PrivacyWorkflowError('conflict');
     return;
    }
    const block = await consentSuppression(tx,c.id);
    const mailbox = privacyHash(email);
    if (r.data.state === 'confirmed' && r.data.noticeId === n.id && r.data.confirmedMailboxDigest === mailbox &&
      c.consentGiven === 'true' && !block && await membership(tx,c.id)) return;
    if (r.data.requestedNoticeId === n.id && r.data.challengeMailboxDigest === mailbox &&
      r.data.challengeSuppression === block && Number(r.data.expiresAtMs) > now().getTime()) return;
    if (pilot) {
     // Keep a rehearsal out of current and future campaign sends, including queued recipients.
     await tx.insert(adminSettings).values({key:operationKey('marketing-pilot-hold',c.id),value:'rehearsal'}).onConflictDoNothing();
    }
    const challenge = value.mutationId;
    const token = confirmationToken(challenge,key);
    const time = now();
    const effective = r.data.state && r.data.state !== 'pending' ? r.data : {
     state:'pending',purpose:'marketing_updates',noticeId:n.id,noticeVersion:n.data.noticeVersion,
    };
    // Pending requests must not replace the person's last verified choice.
    await write(tx,r,'pending',input,'subject:request',{
     ...effective,...pilotFields,requestedAt:time.toISOString(),requestedNoticeId:n.id,challengeMailboxDigest:mailbox,
     challengeSuppression:block,challengeId:challenge,challengeHash:privacyHash(token),expiresAtMs:time.getTime()+24*3600000,
    },{noticeId:n.id,noticeVersion:n.data.noticeVersion,source:'website',state:'pending',...(pilot?{rehearsal:true}:{})});
    await queue(tx,'confirm:'+challenge,{kind:'confirmation',consentId:r.id,challengeId:challenge,subjectId:c.id,noticeId:n.id,...(pilot?{pilotMailbox:pilot}:{})});
   });
  },
  async confirm(challenge:string,token:string,inbox?:string){const pilot=pilotMailbox(inbox);return database.transaction(async tx=>{
   const {contact,r,block} = await verifiedChallenge(tx,challenge,token,pilot);
   const replayed = !r.data.requestedNoticeId;
   const n = await activeNotice(tx,String(r.data.requestedNoticeId??r.data.noticeId),pilot);
   if (replayed && (r.data.state !== 'confirmed' || (!pilot && (contact.consentGiven !== 'true' || block))))
    throw new PrivacyWorkflowError('conflict');
   // The contact lock serializes membership insertion with other confirmations and withdrawals.
   if (!pilot && !await membership(tx,contact.id)) await tx.insert(newsletterSubscriptions).values({contactId:contact.id});
   if (!replayed) {
    const time = now();
    const data = {state:'confirmed',purpose:'marketing_updates',noticeId:n.id,noticeVersion:n.data.noticeVersion,confirmedAt:time.toISOString(),
     challengeId:challenge,challengeHash:r.data.challengeHash,challengeMailboxDigest:r.data.challengeMailboxDigest,
     confirmedMailboxDigest:r.data.challengeMailboxDigest,
     challengeSuppression:pilot ? block : null,expiresAtMs:r.data.expiresAtMs,
     ...(pilot?{pilotMailbox:pilot,pilotRequestId:challenge,challengePilot:pilot}:{})};
    await write(tx,r,'confirmed',{mutationId:randomUUID()},'subject:confirmation',data,{
     noticeId:n.id,noticeVersion:n.data.noticeVersion,source:'email_address_confirmation',state:'confirmed',...(pilot?{rehearsal:true}:{}),
    });
    if(pilot){
     await tx.update(contacts).set({consentGiven:'false'}).where(eq(contacts.id,contact.id));
    }else{
     await tx.delete(adminSettings).where(eq(adminSettings.key,operationKey('marketing-suppressed',contact.id)));
     await tx.update(contacts).set({consentGiven:'true',consentText:String(n.data.english),consentedAt:time}).where(eq(contacts.id,contact.id));
    }
   }
   return {confirmed:true,replayed,contactId:contact.id};
  });},
  async refuse(challenge:string,token:string,inbox?:string){const pilot=pilotMailbox(inbox);return database.transaction(async tx=>{
   const {contact,r} = await verifiedChallenge(tx,challenge,token,pilot);
   if (!r.data.requestedNoticeId) throw new PrivacyWorkflowError('conflict');
   const n = await activeNotice(tx,String(r.data.requestedNoticeId),pilot);
   await write(tx,r,'refused',{mutationId:randomUUID()},'subject:confirmation',{
    ...(pilot?{pilotMailbox:pilot,pilotRequestId:challenge}:{}),state:'refused',purpose:'marketing_updates',noticeId:n.id,noticeVersion:n.data.noticeVersion,refusedAt:now().toISOString(),
   },{noticeId:n.id,noticeVersion:n.data.noticeVersion,source:'signed_confirmation_choice',state:'refused',...(pilot?{rehearsal:true}:{})});
   await tx.update(contacts).set({consentGiven:'false'}).where(eq(contacts.id,contact.id));
   return {refused:true};
  });},
  async intakeCase(value:unknown,operator?:PrivacyAdminIdentity){const input=caseIntake.parse(value);const received=new Date(input.receivedAt);if(received.getTime()>now().getTime()+300000)throw new PrivacyWorkflowError('invalid');return database.transaction(async tx=>{
   if(input.source==='operator'){if(!operator)throw new PrivacyWorkflowError('access_required');await actor(tx,operator);}
   const scope=privacyHash({source:input.source,id:input.sourceId}),r=await lock(tx,'case',scope,input.subjectId);
   if(r.version>0){if(r.data.intakeDigest!==privacyHash({...input,mutationId:null}))throw new PrivacyWorkflowError('conflict');return{caseId:r.id,replayed:true};}
   const responsible=await ownerId(tx);const data={intakeDigest:privacyHash({...input,mutationId:null}),source:input.source,sourceDigest:scope,receivedAt:received.toISOString(),reviewTarget:monthReviewTarget(received).toISOString(),ownerId:responsible,kind:input.kind,state:'open',identity:'not_verified',hold:false,correspondenceRef:input.correspondenceRef??null,outcomes:[]};
   await write(tx,r,'case_received',input,operator?.id??'system:'+input.source,data,{source:input.source,kind:input.kind});await queue(tx,'case:'+r.id+':1',{kind:'privacy_attention',caseId:r.id,caseVersion:1,reason:'new_case'});if(operator)await audit(tx,operator,'case_intake',1);return{caseId:r.id,replayed:false};
  });},
  async caseAction(a:PrivacyAdminIdentity,id:string,value:unknown){const input=caseAction.parse(value);return database.transaction(async tx=>{await actor(tx,a);const [r]=await tx.select().from(records).where(and(eq(records.id,id),eq(records.kind,'case'))).for('update');if(!r)throw new PrivacyWorkflowError('not_found');const d={...r.data};
   const prior=await tx.select().from(events).where(eq(events.mutationId,input.mutationId));if(!prior.length){
    if(input.action==='verify_identity'){if(!input.receiptRef)throw new PrivacyWorkflowError('invalid');d.identity='reviewed';d.identityEvidenceRef=input.receiptRef;}
    else if(input.action==='hold'){d.hold=true;d.state='held';}
    else if(input.action==='start_review'){d.state='reviewing';}
    else if(input.action==='await_information'){d.state='awaiting_information';}
    else if(input.action==='extend_deadline'){if(!input.deadline||!input.receiptRef||Date.parse(input.deadline)<=Date.parse(String(d.reviewTarget)))throw new PrivacyWorkflowError('invalid');d.reviewTarget=input.deadline;d.extensionNoticeRef=input.receiptRef;}
    else if(input.action==='record_outcome'){if(!input.receiptRef||d.identity!=='reviewed')throw new PrivacyWorkflowError('invalid');d.outcomes=[...(Array.isArray(d.outcomes)?d.outcomes:[]),input.receiptRef].slice(-100);}
    else if(input.action==='resolve'){if(d.hold===true||d.identity!=='reviewed'||!Array.isArray(d.outcomes)||!d.outcomes.length)throw new PrivacyWorkflowError('conflict');d.state='resolved';d.closedAt=now().toISOString();}
    else {d.state='open';d.hold=false;}
   }
   const result=await write(tx,r,input.action,input,a.id,d,{reason:input.reason,receiptRef:input.receiptRef??null});
   if(!result.replayed&&input.action==='reopen')await queue(tx,'case:'+id+':'+result.version,{kind:'privacy_attention',caseId:id,caseVersion:result.version,reason:'needs_review'});await audit(tx,a,'case_action',1);return result;
  });},
  async saveNotifications(a:PrivacyAdminIdentity,value:unknown){const input=notificationSettings.parse(value);return database.transaction(async tx=>{await actor(tx,a);if(a.email.toLowerCase()!==options.ownerEmail()?.toLowerCase())throw new PrivacyWorkflowError('access_required');const r=await lock(tx,'configuration','notifications');const result=await write(tx,r,'notification_settings',input,a.id,{...input,individualRoutineEnabled:false},{reviewRef:input.reviewRef});await audit(tx,a,'notification_settings',1);return result;});},
  async saveRetention(a:PrivacyAdminIdentity,value:unknown){const input=retentionInput.parse(value);return database.transaction(async tx=>{await actor(tx,a);if(a.email.toLowerCase()!==options.ownerEmail()?.toLowerCase())throw new PrivacyWorkflowError('access_required');const r=await lock(tx,'retention',input.scope);const result=await write(tx,r,'retention_rule',input,a.id,{scope:input.scope,days:input.days,purpose:input.purpose,reviewRef:input.reviewRef},{reviewRef:input.reviewRef});await audit(tx,a,'retention_rule',1);return result;});},
  async beginRecovery(a:PrivacyAdminIdentity,input:{mutationId:string;reason:string}){return database.transaction(async tx=>{await actor(tx,a);if(a.email.toLowerCase()!==options.ownerEmail()?.toLowerCase())throw new PrivacyWorkflowError('access_required');const r=await lock(tx,'recovery','processing_hold');const result=await write(tx,r,'recovery_hold',input,a.id,{hold:true,startedAt:now().toISOString(),reason:input.reason},{reason:input.reason});await audit(tx,a,'recovery_hold',1);return result;});},
 };
}
export type PrivacyWorkflowStore=ReturnType<typeof createPrivacyWorkflowStore>;
