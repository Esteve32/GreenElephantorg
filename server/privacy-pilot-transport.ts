import type { PrivacyEnvelope } from './privacy-workflow-operations';

type PilotMessage = Pick<PrivacyEnvelope,'from'|'replyTo'|'to'|'subject'|'text'|'html'>;
type Submit = (message: PilotMessage, key: string, jobId: string) => Promise<{providerId: string}>;

/** Recheck the sole destination after obtaining the provider and before submitting. */
export function createPilotTransport(allowedInbox: () => string | undefined, acquire: () => Promise<Submit>) {
  return async (message: PrivacyEnvelope, key: string) => {
    const inbox = allowedInbox();
    const job = /^privacy:([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/i.exec(key);
    if (!inbox || !job || message.to.length !== 1 || message.to[0]?.trim().toLowerCase() !== inbox || message.cc.length !== 0) {
      throw new Error('privacy_pilot_delivery_unavailable');
    }
    const submit = await acquire();
    if (allowedInbox() !== inbox) throw new Error('privacy_pilot_delivery_unavailable');
    // Whitelist the submitted fields: copied recipients or extra provider options cannot travel with a draft.
    const {from,replyTo,subject,text,html} = message;
    return submit({to:[inbox],from,replyTo,subject,text,html},key,job[1]);
  };
}
