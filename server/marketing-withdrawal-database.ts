import { pilotMailbox,recordWorkflowWithdrawal } from './privacy-workflow-store';
import { randomUUID } from 'node:crypto';
import { and,eq,sql } from 'drizzle-orm';
import type { db } from './db';
import { adminSettings, contacts, privacyPreferenceEvents, privacyWorkflowRecords } from '@shared/schema';
import { normalizeEmail,operationKey } from './delivery-security';
import { createMarketingWithdrawal, type WithdrawalStore } from './marketing-withdrawal';

// No transaction starts at import time. The reviewed additive migration must
// precede deployment; missing storage makes a withdrawal fail, never claim success.
export function createDatabaseWithdrawal(database: Pick<typeof db, 'transaction'>, workflowsEnabled: () => boolean, now?: () => Date, pilotInbox?: () => string|undefined) {
  const store: WithdrawalStore = {
    transaction: work => database.transaction(async tx => work({
      async lockContact(contactId) {
        const rows = await tx.select({ id: contacts.id }).from(contacts)
          .where(eq(contacts.id, contactId)).limit(1).for('update');
        return rows.length === 1;
      },
      async suppress(contactId, recordedAt) {
        // A later stop also invalidates a request made while already suppressed,
        // even if the full workflow was switched off before withdrawal.
        const value = JSON.stringify({ suppressed: true, updatedAt: recordedAt.toISOString(), revision: randomUUID() });
        await tx.insert(adminSettings).values({key: operationKey('marketing-suppressed', contactId), value})
          .onConflictDoUpdate({target: adminSettings.key, set: {value}});
      },
      async clearMarketingFlag(contactId) {
        // Preserve historical consent wording and timestamp; do not rewrite evidence.
        await tx.update(contacts).set({ consentGiven: 'false' }).where(eq(contacts.id, contactId));
      },
      async appendOnce(event) {
        if(event.contactId) {
          const inbox=pilotInbox?.();
          let track=workflowsEnabled();
          if(!track && inbox){
            const email=normalizeEmail(inbox);
            const matches=await tx.select({id:contacts.id}).from(contacts)
              .where(sql`lower(btrim(${contacts.email})) = ${email}`).limit(2);
            if(matches.length===1 && matches[0].id===event.contactId){
              const [enrolled]=await tx.select({id:privacyWorkflowRecords.id}).from(privacyWorkflowRecords)
                .where(and(eq(privacyWorkflowRecords.kind,'consent'),eq(privacyWorkflowRecords.subjectId,event.contactId),
                  sql`${privacyWorkflowRecords.data}->>'pilotMailbox' = ${pilotMailbox(inbox)}`));
              track=Boolean(enrolled);
            }
          }
          if(track) await recordWorkflowWithdrawal(tx,event.contactId,event.recordedAt);
        }
        const rows = await tx.insert(privacyPreferenceEvents).values(event)
          .onConflictDoNothing({ target: privacyPreferenceEvents.subjectKey })
          .returning({ id: privacyPreferenceEvents.id });
        return rows.length === 1;
      },
    })),
  };
  return createMarketingWithdrawal(store, now);
}
