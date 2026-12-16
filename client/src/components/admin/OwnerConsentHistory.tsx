import React, { useEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { remainingPrivacyMs, type ChoiceSource, type ChoiceAction, type OwnerHistory } from '@shared/privacy-admin';

const labels: Record<ChoiceAction, string> = {
  unverified: 'Choice needs review',
  pending: 'Confirmation requested', confirmed: 'Consent confirmed', refused: 'Updates declined', withdrawn: 'Consent withdrawn',
};
const sources: Record<ChoiceSource, string> = {
  website: 'Website form', email_address_confirmation: 'Email confirmation',
  signed_confirmation_choice: 'Email choice', signed_preference_link: 'Unsubscribe link',
};
const time = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Europe/Helsinki', dateStyle: 'medium', timeStyle: 'medium',
});
function date(value: string) {
  return <time dateTime={value}>{time.format(new Date(value))}</time>;
}

export function ChoiceEvidence({ result }: { result: OwnerHistory }) {
  if (result.match !== 'one') return <p>{result.match === 'none'
    ? 'No matching website contact. Check the address. No permission can be inferred.'
    : 'The records could not be matched safely. Review them privately before relying on any date.'}</p>;
  const confirmed = result.history.find(event => event.action === 'confirmed');
  const withdrawn = result.history.find(event => event.action === 'withdrawn');
  return <div className="space-y-4 break-words">
    <h3 className="text-xl font-semibold">Newsletter and marketing updates</h3>
    <p>One website contact matched. All times are in Helsinki.</p>
    {result.history.some(event => event.rehearsal) && <p className="font-semibold text-teal-200">One-inbox test entries are labelled below. A test confirmation keeps the inbox outside newsletter sends.</p>}
    {result.suppressed && <p className="font-semibold text-amber-200">Marketing is blocked for this contact.</p>}
    {result.incomplete && <p className="text-amber-200">History is incomplete. Check missing or conflicting evidence before answering. Up to 100 events are shown.</p>}
    <dl className="grid gap-3 sm:grid-cols-2">
      <div><dt>Last confirmation in this history{confirmed?.rehearsal && ' · One-inbox test'}</dt><dd className="font-semibold">{confirmed ? date(confirmed.recordedAt) : 'Not recorded here'}</dd></div>
      <div><dt>Last withdrawal in this history{withdrawn?.rehearsal && ' · One-inbox test'}</dt><dd className="font-semibold">{withdrawn ? date(withdrawn.recordedAt)
        : result.ledgerWithdrawalAt ? 'See the separate unsubscribe log below' : 'Not recorded here'}</dd></div>
    </dl>
    <p><strong>Separate unsubscribe log</strong> {result.ledgerWithdrawalAt ? date(result.ledgerWithdrawalAt) : 'No linked entry'}</p>
    {result.ledgerWithdrawalAt && <p>This log keeps one withdrawal per contact. It can repeat an event below or predate a later choice.</p>}
    <p>Current notice version on file — {result.currentNoticeVersion ?? 'Unverified'}</p>
    {result.history.length ? <ol className="space-y-3" aria-label="Recorded choices, newest first">
      {result.history.map((event, index) => <li className="border-t border-white/20 pt-3" key={index}>
        <strong>{labels[event.action]}{event.rehearsal && ' · One-inbox test'}</strong> — {date(event.recordedAt)}
        <div className="text-white/80">{event.source ? sources[event.source] : 'Source unknown'} · Notice version {event.noticeVersion ?? 'unknown'}</div>
      </li>)}
    </ol> : <p>No dated choices in the website workflow. An older contact or preference alone cannot prove permission.</p>}
    <p className="font-semibold">Use this evidence to answer a request. Keep marketing on hold.</p>
  </div>;
}

export default function OwnerConsentHistory({ accessExpiresAt, deadline }: { accessExpiresAt: string; deadline: number }) {
  const input = useRef<HTMLInputElement>(null);
  const pending = useRef<AbortController | null>(null);
  const [result, setResult] = useState<OwnerHistory | null>(null);
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const [help, setHelp] = useState(false);
  const expiry = Date.parse(accessExpiresAt);
  const expired = () => !Number.isFinite(expiry) || !Number.isFinite(deadline)
    || Date.now() >= expiry || performance.now() >= deadline;

  function clear() {
    pending.current?.abort();
    pending.current = null;
    if (input.current) input.current.value = '';
    setBusy(false); setResult(null); setMessage('');
  }
  useEffect(() => {
    const hide = () => { if (document.hidden) clear(); };
    document.addEventListener('visibilitychange', hide);
    window.addEventListener('pagehide', clear);
    const timer = setTimeout(clear, Math.max(0, Math.min(expiry - Date.now(), deadline - performance.now())));
    return () => {
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', hide);
      window.removeEventListener('pagehide', clear);
      pending.current?.abort();
    };
  }, [expiry, deadline]);

  async function search(event: React.FormEvent) {
    event.preventDefault();
    if (pending.current || !input.current) return;
    const email = input.current.value.trim();
    clear();
    if (expired() || document.hidden) {
      setMessage('Sign in again before searching.'); return;
    }
    const controller = new AbortController();
    pending.current = controller;
    setBusy(true);
    try {
      const startedAt = performance.now();
      const response = await fetch('/api/admin/privacy/consent-history', {
        method: 'POST', credentials: 'same-origin', cache: 'no-store', redirect: 'error',
        signal: controller.signal, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email }),
      });
      if (!response.ok) {
        if (!controller.signal.aborted) setMessage(response.status === 400
          ? 'Check the address and try again.' : 'History could not be verified. Check owner access and the search setting.');
        return;
      }
      const body = await response.json();
      if (controller.signal.aborted || document.hidden) return;
      if (body.accessExpiresAt !== accessExpiresAt || expired() ||
          remainingPrivacyMs(body, performance.now() - startedAt) <= 0) {
        setMessage('Sign in again before searching.'); return;
      }
      setResult(body.result);
    } catch {
      if (!controller.signal.aborted) setMessage('The search did not finish. No dates have been verified.');
    } finally {
      if (pending.current === controller) { pending.current = null; setBusy(false); }
    }
  }

  return <section aria-label="Owner consent search" className="space-y-4 rounded-xl border border-white/15 bg-white/5 p-5">
    <h2 className="text-xl font-semibold">Find one person’s choices</h2>
    <p>Read only. Each search is logged. Check the person’s identity before sharing any details.</p>
    <Tooltip><TooltipTrigger asChild>
      <button type="button" className="text-teal-200 underline underline-offset-4" aria-expanded={help}
        aria-controls="owner-history-help" onClick={() => setHelp(!help)}>How do I read these dates?</button>
    </TooltipTrigger><TooltipContent>Confirmation records a yes. Withdrawal records a later stop request.</TooltipContent></Tooltip>
    <p hidden={!help} id="owner-history-help">The notice is the wording shown when someone chose. A request still waiting for confirmation is not permission. For example, if someone agreed in May and stopped in June, check both dates and keep updates blocked.</p>
    <form className="space-y-3" onSubmit={search} autoComplete="off">
      <label className="block">Customer or subscriber email
        <input ref={input} type="email" autoComplete="off" autoCapitalize="none" spellCheck={false}
          className="mt-2 block w-full rounded border border-white/30 bg-[#111820] p-3 text-white"
          required maxLength={254} disabled={busy} onChange={() => { setResult(null); setMessage(''); }} />
      </label>
      <div className="flex flex-wrap gap-3">
        <Button type="submit" disabled={busy}>{busy ? 'Checking…' : 'Find choices'}</Button>
        <Button type="button" variant="outline" onClick={() => { clear(); input.current?.focus(); }}>Clear search</Button>
      </div>
    </form>
    <div role="status">{message}{result && <ChoiceEvidence result={result} />}</div>
  </section>;
}
