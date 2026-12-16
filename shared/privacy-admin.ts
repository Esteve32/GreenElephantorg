/** Minimal read model: no addresses, contact keys, Scan answers or message bodies. */
export interface PrivacyWithdrawalPage {
  events: { id: string; recordedAt: string; contactLinked: boolean }[];
  nextCursor: string | null;
  accessExpiresAt: string;
  ownerHistory?: true;
  ownerPilot?: true;
  accessRemainingMs?: number;
}

export function tabAfterPrivacyRefresh(selected: string, page: Pick<PrivacyWithdrawalPage, 'ownerPilot'>): string {
  return selected === 'pilot' && !page.ownerPilot ? 'overview' : selected;
}

// Use the shorter of the wall-clock deadline and the server's remaining
// session time. Subtract the entire round trip to avoid extending the session.
export function remainingPrivacyMs(
  page: { accessExpiresAt: string; accessRemainingMs?: number },
  elapsedMs: number, now = Date.now(),
): number {
  const expiry = Date.parse(page.accessExpiresAt);
  const duration = page.accessRemainingMs;
  if (!Number.isFinite(expiry) || !Number.isFinite(elapsedMs) || elapsedMs < 0 ||
      typeof duration !== 'number' || !Number.isFinite(duration) || duration <= 0 ||
      !Number.isFinite(now)) return 0;
  return Math.max(0, Math.min(expiry - now, duration - elapsedMs));
}

export type ChoiceAction = 'unverified' | 'pending' | 'confirmed' | 'withdrawn' | 'refused';
export type ChoiceSource = 'website' | 'email_address_confirmation' | 'signed_confirmation_choice' | 'signed_preference_link';
export type OwnerHistory =
  | { match: 'none' | 'ambiguous' }
  | {
      match: 'one';
      suppressed: boolean;
      ledgerWithdrawalAt: string | null;
      currentNoticeVersion: string | null;
      history: {
        action: ChoiceAction;
        recordedAt: string;
        source: ChoiceSource | null;
        rehearsal?: true;
        noticeVersion: string | null;
      }[];
      incomplete: boolean;
    };
