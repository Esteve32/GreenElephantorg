import { useEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { pilotMarketingNotice as notice, type PilotJob, type PilotJobKind, type PilotReview, type PilotStatus } from '@shared/pilot-marketing-notice';

const endpoint = '/api/admin/privacy/pilot';
const titles: Record<PilotJobKind, string> = { confirmation: 'Private confirmation', confirmation_receipt: 'Separate receipt' };
const states: Record<string, string> = {
  pending_approval: 'Ready to review', approved: 'Approved', submitting: 'Submission in progress',
  accepted: 'Accepted by the mail service', delivered: 'Delivered', bounced: 'Bounced', complained: 'Complaint received',
  unknown: 'Delivery unclear. Check with the mail service before trying again.', cancelled: 'Closed',
};
async function request(path: string, signal: AbortSignal, body?: unknown) {
  const res = await fetch(endpoint + path, { method: body === undefined ? 'GET' : 'POST',
    credentials: 'same-origin', cache: 'no-store', redirect: 'error', signal,
    ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }) });
  if (!res.ok) throw new Error(String(res.status));
  return res.json();
}

export default function OwnerSubscriptionPilot({ onHistory, accessExpiresAt, deadline }: {
  onHistory: () => void; accessExpiresAt: string; deadline: number;
}) {
  const [status, setStatus] = useState<PilotStatus | null>(null);
  const [review, setReview] = useState<PilotReview | null>(null);
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(true);
  const controller = useRef<AbortController | null>(null);
  const expiry = Date.parse(accessExpiresAt);
  const expired = () => !(Date.now() < expiry && performance.now() < deadline);
  function clearPrivateState() {
    controller.current?.abort(); controller.current = null;
    setReview(null); setStatus(null); setMessage(''); setBusy(false);
  }

  async function run(work: (signal: AbortSignal) => Promise<void>) {
    if (expired() || document.hidden) { clearPrivateState(); return; }
    if (controller.current) return;
    const task = new AbortController();
    controller.current = task;
    setBusy(true); setMessage(''); setReview(null);
    try { await work(task.signal); }
    catch (error) {
      if (!task.signal.aborted) {
        setStatus(null); setReview(null);
        const statusCode = error instanceof Error ? error.message : '';
        setMessage(statusCode === '401' || statusCode === '403' ? 'Sign in with the owner passkey again.'
          : 'Refresh the test status. If you tried to send a message, check its recorded outcome before sending again.');
      }
    } finally { if (controller.current === task) { controller.current = null; setBusy(false); } }
  }
  async function refresh(signal: AbortSignal) {
    const next = await request('', signal);
    if (!signal.aborted && !expired() && !document.hidden) setStatus(next);
  }
  useEffect(() => {
    void run(refresh);
    const hide = () => { if (document.hidden) clearPrivateState(); };
    const timer = setTimeout(clearPrivateState, Math.max(0, Math.min(expiry - Date.now(), deadline - performance.now())));
    window.addEventListener('pagehide', clearPrivateState);
    document.addEventListener('visibilitychange', hide);
    return () => {
      clearTimeout(timer);
      window.removeEventListener('pagehide', clearPrivateState);
      document.removeEventListener('visibilitychange', hide);
      controller.current?.abort(); controller.current = null;
    };
  }, [expiry, deadline]);

  function activate() {
    void run(async signal => {
      await request('/notice', signal, { mutationId: crypto.randomUUID() });
      await refresh(signal);
    });
  }
  function preview(job: PilotJob) {
    void run(async signal => {
      const next = await request('/review', signal, { id: job.id, kind: job.kind });
      if (!signal.aborted && !expired() && !document.hidden) setReview(next);
    });
  }
  function send(draft: PilotReview) {
    void run(async signal => {
      const result = await request('/send', signal, { id: draft.id, kind: draft.kind, version: draft.version, fingerprint: draft.fingerprint });
      await refresh(signal);
      if (!signal.aborted) setMessage(states[result.state] || 'Check the recorded outcome below.');
    });
  }

  return <section aria-label="One-inbox subscription test" className="space-y-4 rounded-xl border border-white/15 bg-white/5 p-5">
    <h2 className="text-xl font-semibold">One-inbox subscription test</h2>
    <p>Only the approved test inbox can take part. Test confirmations keep this inbox outside newsletter sends.</p>
    <details><summary className="cursor-pointer text-teal-200">Read the wording for this test</summary>
      <p className="mt-2">Version {notice.noticeVersion}</p>
      <p className="mt-2">{notice.english}</p><p lang="fr" className="mt-2">{notice.french}</p></details>
    {status && <>
      {status.active ? <p><a className="text-teal-200 underline" href="/api/email/preferences" target="_blank" rel="noreferrer">Open the test form in a new tab</a>. After you request confirmation, return here and refresh the test status.</p>
        : <Button disabled={busy} onClick={activate}>Activate this wording for the test inbox</Button>}
      {status.active && !status.jobs.length && <p>No confirmation or receipt is ready for review.</p>}
      {!!status.jobs.length && <ul className="space-y-3">{status.jobs.map(job => <li key={job.id}>
        <strong>{titles[job.kind]}</strong> · {states[job.state] || 'Check message status'}
        {['pending_approval', 'approved'].includes(job.state) && <Button className="ml-3" variant="outline" disabled={busy}
          onClick={() => preview(job)}>Review {titles[job.kind].toLowerCase()}</Button>}
      </li>)}</ul>}
      {!status.mailEnabled && <p>Sending test email is turned off.</p>}
    </>}
    {review && <section className="space-y-2 border-t border-white/20 pt-3" aria-label="Test message preview">
      <h3 className="font-semibold">{review.subject}</h3>
      <p>From {review.from}<br />To {review.to}<br />Replies go to {review.replyTo}</p>
      <p className="whitespace-pre-wrap">{review.text}</p>
      <Button disabled={busy || !status?.mailEnabled} onClick={() => send(review)}>Send this {review.kind === 'confirmation' ? 'confirmation' : 'receipt'} to the test inbox</Button>
    </section>}
    <div role="status">{busy ? 'Checking…' : message}</div>
    <div className="flex flex-wrap gap-3"><Button variant="outline" disabled={busy} onClick={() => void run(refresh)}>Refresh test status</Button>
      <Button variant="outline" onClick={onHistory}>Open consent history</Button></div>
  </section>;
}
