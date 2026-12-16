// Do not use the full workflow switch to enable the owner search.
// Unexpected or overlapping preview settings keep both paths closed.
// The independent signed-unsubscribe handler remains available in all modes.
export function privacyMode(env: Record<string, string | undefined>): 'off' | 'owner_history' | 'workflows' {
  const preview = env.PRIVACY_OWNER_HISTORY_ENABLED;
  if (preview === undefined || preview === 'false') {
    return env.PRIVACY_WORKFLOWS_ENABLED === 'true' ? 'workflows' : 'off';
  }
  const quiet = [env.PRIVACY_WORKFLOWS_ENABLED, env.PRIVACY_WORKER_ENABLED, env.PRIVACY_MAIL_SENDING_ENABLED]
    .every(value => value === undefined || value === 'false');
  return preview === 'true' && quiet && env.ADMIN_OWNER_PASSKEY_ENABLED === 'true' ? 'owner_history' : 'off';
}
