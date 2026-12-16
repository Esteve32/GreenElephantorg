import { and, desc, eq, or, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { adminSettings, adminUsers, auditLogs, contacts, privacyPreferenceEvents as ledger,
  privacyWorkflowEvents as events, privacyWorkflowRecords as records } from '@shared/schema';
import type { ChoiceAction, ChoiceSource, OwnerHistory } from '@shared/privacy-admin';
import type { PrivacyAdminIdentity } from './privacy-admin-access';
import type { db } from './db';
import { normalizeEmail, operationKey } from './delivery-security';

const sourceFor: Record<Exclude<ChoiceAction, 'unverified'>, ChoiceSource> = {
  pending: 'website', confirmed: 'email_address_confirmation',
  withdrawn: 'signed_preference_link', refused: 'signed_confirmation_choice',
};
const versionLabel = (value: unknown) =>
  typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9 ._/-]{0,63}$/.test(value) ? value : null;
const notice = alias(records, 'marketing_notice');
const isMarketingNotice = and(eq(notice.kind, 'notice'), sql`${notice.data}->>'purpose' = 'marketing_updates'`,
  sql`${notice.data}->'published' = 'true'::jsonb`);
const linkedVersion = sql<string | null>`${notice.data}->>'noticeVersion'`;
const limit = 100;

export async function readOwnerHistory(
  database: Pick<typeof db, 'transaction'>, actor: PrivacyAdminIdentity, address: string,
): Promise<OwnerHistory> {
  const email = normalizeEmail(address);
  return database.transaction(async tx => {
    const [active] = await tx.select({ id: adminUsers.id }).from(adminUsers).where(and(
      eq(adminUsers.id, actor.id), eq(adminUsers.email, actor.email), eq(adminUsers.role, 'super_admin'),
      eq(adminUsers.isActive, 'true'), eq(adminUsers.googleId, actor.googleId ?? ''),
    )).for('share');
    if (!active || !actor.googleId) throw Error('privacy_access_required');

    // The audit is the only write. Return no results if its transaction fails.
    async function audited(result: OwnerHistory): Promise<OwnerHistory> {
      await tx.insert(auditLogs).values({
        userEmail: actor.email, actionType: 'privacy_owner_history_read', resource: '/admin/ropa',
        details: { actorId: actor.id, returnedRows: result.match === 'one' ? 1 : 0 }, ipAddress: null,
      });
      return result;
    }
    const matches = await tx.select({ id: contacts.id }).from(contacts)
      .where(sql`lower(btrim(${contacts.email})) = ${email}`).limit(2);
    if (matches.length !== 1) return audited({ match: matches.length ? 'ambiguous' : 'none' });
    const id = matches[0].id;
    const scope = operationKey('privacy-consent', id);
    const rows = await tx.select({
      id: records.id, subjectId: records.subjectId, scope: records.scopeKey, version: records.version,
      purpose: sql<string | null>`${records.data}->>'purpose'`,
    }).from(records).where(and(eq(records.kind, 'consent'),
      or(eq(records.subjectId, id), eq(records.scopeKey, scope)))).limit(2);
    const record = rows[0];
    if (rows.length > 1 || (record && (record.subjectId !== id || record.scope !== scope ||
      record.purpose !== 'marketing_updates'))) return audited({ match: 'ambiguous' });

    // The independent ledger retains one signed withdrawal per subject.
    // It can predate later choices and can also describe the same transition.
    const subject = operationKey('marketing-withdrawal', id);
    const links = await tx.select({ at: ledger.recordedAt, contact: ledger.contactId, key: ledger.subjectKey })
      .from(ledger).where(and(eq(ledger.purpose, 'marketing_updates'), eq(ledger.action, 'withdrawn'),
        or(eq(ledger.contactId, id), eq(ledger.subjectKey, subject)))).limit(2);
    if (links.length > 1 || links.some(l => l.key !== subject || (l.contact !== null && l.contact !== id)))
      return audited({ match: 'ambiguous' });
    const [block] = await tx.select({ key: adminSettings.key }).from(adminSettings)
      .where(eq(adminSettings.key, operationKey('marketing-suppressed', id)));
    const [current] = await tx.select({ version: linkedVersion }).from(records).innerJoin(notice,
      and(isMarketingNotice, sql`${notice.id} = ${records.data}->>'noticeId'`))
      .where(and(eq(records.kind, 'configuration'), eq(records.scopeKey, 'notice:marketing_updates')));

    // Event dates survive a later withdrawal or resubscription. Older versions
    // stored only the notice ID. Never substitute today's wording or contact date.
    const changes = record ? await tx.select({
      action: events.action, at: events.recordedAt, version: events.version,
      source: sql<string | null>`${events.evidence}->>'source'`,
      rehearsal: sql<boolean>`coalesce(${events.evidence}->'rehearsal' = 'true'::jsonb, false)`,
      state: sql<string | null>`${events.evidence}->>'state'`,
      savedVersion: sql<string | null>`${events.evidence}->>'noticeVersion'`, linkedVersion,
    }).from(events).leftJoin(notice, and(isMarketingNotice, sql`${notice.id} = ${events.evidence}->>'noticeId'`))
      .where(eq(events.recordId, record.id)).orderBy(desc(events.version)).limit(limit + 1) : [];
    let incomplete = changes.length > limit || Boolean(record && (!changes.length || changes.length !== record.version));
    const history = changes.slice(0, limit).flatMap((event, index) => {
      if (event.version !== record.version - index) incomplete = true;
      const action = event.action as keyof typeof sourceFor;
      const source = Object.hasOwn(sourceFor, action) && event.source === sourceFor[action]
        ? sourceFor[action] : null;
      const conflict = event.savedVersion !== null && event.linkedVersion !== null &&
        event.savedVersion !== event.linkedVersion;
      const noticeVersion = conflict ? null : versionLabel(event.savedVersion ?? event.linkedVersion);
      // Do not turn contradictory or unsupported evidence into a confirmed
      // choice. Preserve the time of the entry so the owner can review the gap.
      const supported = source !== null && !conflict && (event.state === null || event.state === action)
        && (action !== 'confirmed' || (noticeVersion !== null && event.state === 'confirmed'));
      if (!supported || !noticeVersion) incomplete = true;
      const displayAction: ChoiceAction = supported ? action : 'unverified';
      return [{ action: displayAction, recordedAt: event.at.toISOString(), source, noticeVersion,
        ...(event.rehearsal ? { rehearsal: true as const } : {}) }];
    });
    return audited({ match: 'one', suppressed: Boolean(block), currentNoticeVersion: versionLabel(current?.version),
      ledgerWithdrawalAt: links[0]?.at.toISOString() ?? null, history, incomplete });
  }, { isolationLevel: 'repeatable read' });
}
