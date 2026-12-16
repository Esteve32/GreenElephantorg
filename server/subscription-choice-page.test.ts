import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { subscriptionChoicePage } from './subscription-choice-page';

const notice = {
  id: randomUUID(),
  purpose: 'marketing_updates',
  version: 'reviewed-fixture-v1',
  english: 'Example wording with tips & invitations.',
  french: 'Exemple de conseils et d’invitations.',
};

test('displays the exact bilingual notice as text and links to both privacy policies', () => {
  const html = subscriptionChoicePage({ ...notice, french: 'Exemple de <em>texte</em> approuvé.' });
  assert.ok(html.includes('Example wording with tips &amp; invitations.'));
  assert.ok(html.includes('<p lang="fr">Exemple de &lt;em&gt;texte&lt;/em&gt; approuvé.</p>'));
  assert.ok(html.includes(notice.version));
  assert.ok(html.includes(`name="noticeId" value="${notice.id}"`));
  assert.match(html, /href="\/privacy"/);
  assert.match(html, /href="\/fr\/privacy"/);
});

test('renders no consent form from a missing or incomplete notice or another purpose', () => {
  for (const invalid of [null, { ...notice, id: '' }, { ...notice, version: '' },
    { ...notice, english: '' }, { ...notice, french: '' }, { ...notice, purpose: 'service' }]) {
    assert.throws(() => subscriptionChoicePage(invalid));
  }
});

test('requires a new affirmative choice and a blank email field for a private confirmation', () => {
  const html = subscriptionChoicePage(notice);
  const checkbox = html.match(/<input\b[^>]*type="checkbox"[^>]*>/)?.[0];
  const email = html.match(/<input\b[^>]*type="email"[^>]*>/)?.[0];
  assert.ok(checkbox && email);
  assert.match(checkbox, /name="positiveChoice" value="yes"/);
  assert.match(checkbox, /\brequired\b/);
  assert.doesNotMatch(checkbox, /\bchecked\b/);
  assert.match(email, /name="email"/);
  assert.match(email, /\brequired\b/);
  assert.doesNotMatch(email, /\bvalue=/);
  assert.match(html, /action="\/api\/email\/preferences" method="post"/);
  assert.match(html, /label for="email"/);
  assert.match(html, /Open the private link in your inbox and confirm your choice/);

  const mutation = /name="mutationId" value="([a-f0-9-]{36})"/;
  const first = html.match(mutation)?.[1];
  const second = subscriptionChoicePage(notice).match(mutation)?.[1];
  assert.ok(first && second);
  assert.notEqual(first, second);
});

test('points to signed newsletter withdrawal and offers a human route if the message is unavailable', () => {
  const html = subscriptionChoicePage(notice);
  assert.match(html, /href="#stop"/);
  assert.match(html, /unsubscribe link in a Green Elephant newsletter and confirm/);
  assert.match(html, /e-mails nécessaires à un service/);
  assert.match(html, /href="mailto:esteve@greenelephant\.org"/);
  assert.equal((html.match(/<form\b/g) ?? []).length, 1);
});
