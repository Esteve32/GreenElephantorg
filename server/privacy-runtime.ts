import { privacyMode, privacyRehearsalInbox } from './privacy-mode';
import { SITE_ORIGIN } from '@shared/page-metadata';
import { createPilotTransport } from './privacy-pilot-transport';
import { getUncachableResendClient } from './resend-client';
import { isConnectorEnabled } from './lib/connectorGuard';
import { db } from './db';
import { createPrivacyWorkflowStore,PrivacyWorkflowError } from './privacy-workflow-store';
import { createPrivacyOperations } from './privacy-workflow-operations';
import { startPrivacyWorker } from './privacy-worker';
import { publicSiteOrigin } from './delivery-security';
export const privacyEnabled = () => privacyMode(process.env) === 'workflows';
export const pilotInbox = () => privacyRehearsalInbox(process.env);
export function pilotMailEnabled(): boolean {
  if (!pilotInbox() || process.env.PRIVACY_REHEARSAL_MAIL_ENABLED !== 'true' || !confirmationKey()
      || (process.env.EMAIL_UNSUBSCRIBE_SECRET?.length ?? 0) < 32 || !process.env.PRIVACY_MAIL_FROM || !process.env.PRIVACY_MAIL_REPLY_TO) return false;
  try { return publicSiteOrigin(process.env.PUBLIC_SITE_URL) === SITE_ORIGIN; }
  catch { return false; }
}
export const pilotMailReady = async () => pilotMailEnabled() && await isConnectorEnabled('resend');
export const sendPilotMail = createPilotTransport(() => pilotMailEnabled() ? pilotInbox() : undefined, async () => {
  if (!await isConnectorEnabled('resend')) throw new PrivacyWorkflowError('unavailable');
  const {client} = await getUncachableResendClient();
  return async (message,key,jobId) => {
    const result = await client.emails.send({...message,tags:[{name:'privacy_job',value:jobId}]},{idempotencyKey:key});
    if (!result.data?.id) throw new PrivacyWorkflowError('unavailable');
    return {providerId:result.data.id};
  };
});
function confirmationKey(){const value=process.env.PRIVACY_CONFIRMATION_KEY;return value&&/^[A-Fa-f0-9]{64}$/.test(value)?Buffer.from(value,'hex'):undefined;}
export const privacyStore=createPrivacyWorkflowStore(db,{ownerEmail:()=>process.env.ADMIN_OWNER_EMAIL,confirmationKey});
export const privacyOperations=createPrivacyOperations(db,{ownerEmail:()=>process.env.ADMIN_OWNER_EMAIL,mailConfiguration:async()=>{
 const key=confirmationKey(),from=process.env.PRIVACY_MAIL_FROM,replyTo=process.env.PRIVACY_MAIL_REPLY_TO;
 const aliases=(process.env.PRIVACY_ATTENTION_ALIASES??'').split(',').map(x=>x.trim()).filter(Boolean);
 if(!key||!from||!replyTo)throw new PrivacyWorkflowError('unavailable');
 return{from,replyTo,aliases,traceCc:['email@estevepannetier.com'],origin:publicSiteOrigin(process.env.PUBLIC_SITE_URL),confirmationKey:key,weeklyRecipients:{owner:process.env.ADMIN_OWNER_EMAIL,daily:process.env.PRIVACY_WEEKLY_DAILY_RECIPIENT}};
}});
// Importing this module neither queries the database nor starts a worker.
export const startConfiguredPrivacyWorker=()=>startPrivacyWorker(privacyOperations,{enabled:()=>privacyEnabled()&&process.env.PRIVACY_WORKER_ENABLED==='true',sendingEnabled:()=>process.env.PRIVACY_MAIL_SENDING_ENABLED==='true'});
