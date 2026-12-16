import { z } from 'zod';

// Do not use the full workflow switch to enable the owner search.
// Unexpected or overlapping preview settings keep both paths closed.
// The independent signed-unsubscribe handler remains available in all modes.
export function privacyMode(env: Record<string, string | undefined>): 'off' | 'owner_history' | 'workflows' {
  const preview = env.PRIVACY_OWNER_HISTORY_ENABLED;
  if (preview === undefined || preview === 'false') {
    // A rehearsal setting cannot activate the wider workflow or its worker.
    if (env.PRIVACY_REHEARSAL_INBOX || env.PRIVACY_REHEARSAL_MAIL_ENABLED === 'true') return 'off';
    return env.PRIVACY_WORKFLOWS_ENABLED === 'true' ? 'workflows' : 'off';
  }
  const quiet = [env.PRIVACY_WORKFLOWS_ENABLED, env.PRIVACY_WORKER_ENABLED, env.PRIVACY_MAIL_SENDING_ENABLED]
    .every(value => value === undefined || value === 'false');
  return preview === 'true' && quiet && env.ADMIN_OWNER_PASSKEY_ENABLED === 'true' ? 'owner_history' : 'off';
}
/** Private deployment configuration. Invalid pilot settings leave owner history available. */
export function privacyRehearsalInbox(env: Record<string, string | undefined>): string | undefined {
  if (privacyMode(env) !== 'owner_history') return;
  const mailbox = z.string().email().max(254).safeParse(env.PRIVACY_REHEARSAL_INBOX?.trim());
  if (mailbox.success) return mailbox.data.toLowerCase();
}
