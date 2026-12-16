import { db } from './db';
import { createDatabaseWithdrawal } from './marketing-withdrawal-database';
import { privacyMode, privacyRehearsalInbox } from './privacy-mode';

// Signed withdrawal still suppresses marketing and records the independent
// unsubscribe entry when the full workflow is off or settings conflict.
export const withdrawMarketingWithHistory = createDatabaseWithdrawal(
  db, () => privacyMode(process.env) === 'workflows', undefined, () => privacyRehearsalInbox(process.env),
);
