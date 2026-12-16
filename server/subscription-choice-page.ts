import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { noticeInput } from '@shared/privacy-workflows';
import { escapeEmailHtml } from './scan-results-email';

const publicNotice = noticeInput.pick({ purpose: true, english: true, french: true })
  .extend({ id: z.string().uuid(), version: noticeInput.shape.noticeVersion });

/** Render the current notice supplied by the store. A missing translation closes the form. */
export function subscriptionChoicePage(value: unknown, rehearsal = false): string {
  const notice = publicNotice.parse(value);
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Email preferences / Préférences e-mail · Green Elephant</title></head>
<body><main>
<h1>Green Elephant · Email preferences / <span lang="fr">Préférences e-mail</span></h1>
${rehearsal ? '<p><strong>One-inbox rehearsal / <span lang="fr">Test avec une seule adresse</span></strong></p><p>Use your approved test inbox. This records a test choice in Consent history. The inbox stays excluded from both newsletter groups.</p><p lang="fr">Utilisez l’adresse approuvée pour le test. Votre choix sera enregistré comme test dans l’historique des consentements. Cette adresse reste exclue des deux groupes de la lettre d’information.</p>' : ''}
<p><a href="#stop">Stop marketing emails / <span lang="fr">Arrêter les e-mails marketing</span></a></p>
<section aria-labelledby="receive">
<h2 id="receive">Receive marketing emails / <span lang="fr">Recevoir les e-mails marketing</span></h2>
<p>Notice version / <span lang="fr">Version de la notice</span> · ${escapeEmailHtml(notice.version)}</p>
<p>${escapeEmailHtml(notice.english)}</p>
<p lang="fr">${escapeEmailHtml(notice.french)}</p>
<p><a href="/privacy">Privacy policy</a> · <a lang="fr" hreflang="fr" href="/fr/privacy">Politique de confidentialité</a></p>
<form action="/api/email/preferences" method="post">
<input type="hidden" name="noticeId" value="${notice.id}">
<input type="hidden" name="mutationId" value="${randomUUID()}">
<p><label for="email">Email address / <span lang="fr">Adresse e-mail</span></label><br>
<input id="email" name="email" type="email" autocomplete="email" autocapitalize="none" spellcheck="false" maxlength="254" required></p>
<p><label><input type="checkbox" name="positiveChoice" value="yes" required>
I want Green Elephant to send me these emails. / <span lang="fr">Je souhaite recevoir ces e-mails de Green Elephant.</span></label></p>
<p id="confirmation">${rehearsal ? 'Open the private link and confirm your test choice.' : 'Open the private link in your inbox and confirm your choice to start receiving updates.'}</p>
<p id="confirmation-fr" lang="fr">${rehearsal ? 'Ouvrez le lien personnel et confirmez votre choix pour le test.' : 'Ouvrez le lien personnel reçu par e-mail et confirmez votre choix pour commencer à recevoir les actualités.'}</p>
<button type="submit" aria-describedby="confirmation confirmation-fr">Request confirmation / <span lang="fr">Demander une confirmation</span></button>
</form></section>
<section aria-labelledby="stop">
<h2 id="stop">Stop marketing emails / <span lang="fr">Arrêter les e-mails marketing</span></h2>
<p>Open the unsubscribe link in a Green Elephant newsletter and confirm that you want to stop. You can still receive emails needed for a service you ordered.</p>
<p lang="fr">Ouvrez le lien de désinscription dans une newsletter de Green Elephant et confirmez votre désinscription. Vous pourrez toujours recevoir les e-mails nécessaires à un service que vous avez commandé.</p>
<p>If you no longer have a newsletter, contact us. / <span lang="fr">Si vous n’avez plus de newsletter, contactez-nous.</span></p>
<p><a href="mailto:esteve@greenelephant.org">esteve@greenelephant.org</a></p>
</section></main></body></html>`;
}
