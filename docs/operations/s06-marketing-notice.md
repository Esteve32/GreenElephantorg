# S06.4 · Optional marketing emails

**Purpose approved on 16 December 2026.** Estève chose one optional checkbox covering learning tips and invitations to workshops, including paid training. The English and French paragraphs below are the proposed notice text. The proposed version is `marketing-updates-2026-12-16-v1` for `marketing_updates`. The rehearsal uses a separate test notice. The mailing organisation, reply handling, provider description and retention still need factual review before a public launch.

## English

Green Elephant will use your email address to send you practical tips on AI and communication, and invitations to workshops, including paid training. These emails are optional. To start or restart them, tick the box. We’ll email you a private link. Open it and choose “Confirm my subscription”. You can stop these emails at any time using the unsubscribe link in a newsletter or by writing to Estève at esteve@greenelephant.org. We keep a dated record of your choice and the notice version. You can receive receipts and messages needed for a service you request with either choice. Read our privacy information at https://greenelephant.org/privacy.

## Français

Green Elephant utilisera votre adresse e-mail pour vous envoyer des conseils pratiques sur l’IA et la communication, ainsi que des invitations à des ateliers, dont des formations payantes. Ces e-mails sont facultatifs. Pour vous inscrire ou vous réinscrire, cochez la case. Vous recevrez un lien privé par e-mail. Ouvrez-le et choisissez « Confirmer mon inscription ». Vous pouvez vous désinscrire à tout moment par le lien de désinscription dans la lettre d’information ou en écrivant à Estève à l’adresse esteve@greenelephant.org. Nous enregistrons la date de votre choix et la version de cette notice. Quel que soit votre choix, vous pouvez recevoir les reçus et les messages nécessaires au service demandé. Pour savoir comment nous traitons vos données, consultez https://greenelephant.org/fr/privacy.

## What the visitor chooses

Show the active notice before asking for the email address and choice. Use an empty box labelled “I want Green Elephant to send me these emails.” or « Je souhaite recevoir ces e-mails de Green Elephant. » Give both privacy pages accessible links. If the notice cannot be loaded, keep sign-up unavailable. Leaving a box empty on a public form records no change to anyone’s existing permission.

| Existing choice | Meaning for this rehearsal |
| --- | --- |
| Optional newsletter emails | One permission covers the learning tips and workshop invitations described above. Turning it off withdraws that permission. Turning it back on requires a fresh affirmative choice and confirmation from the inbox. |
| Webinar replay and updates | The replay form combines the requested replay with notices of upcoming webinars. Route the replay as requested. Keep this existing choice outside the newsletter pool. |
| Calendar alerts | Webinar and practice-session notifications are a narrower purpose. Selecting them does not grant the newsletter permission. |
| Flow Check or Scan | The Flow Check combines results and related insights. The Scan interest form offers communication insights and occasional updates. Preserve each form’s stated scope. |
| Equinoxe Retreat waitlist | The box asks for contact about retreat availability and updates. Keep the choice tied to this retreat. |
| Signals quiz | The box asks for personalised guidance based on the person's quiz results. Use it for that guidance. |
| Purchase, receipt or enquiry | Use the address to fulfil the requested service or reply to the enquiry. The Satellite checkout expressly says a purchase does not subscribe the buyer. |
| Optional website analytics | This choice concerns website usage measurements. It supplies no email permission. |

Topic, event and frequency choices would need their own wording and storage before the website could offer them. Historical preferences and existing subscriber or CRM entries supply no new permission in this rehearsal.

## Factual checks before public activation

1. The owner has approved the combined purpose. Confirm who is responsible for this mailing, how the published privacy pages identify them, and who will monitor the listed address and record a withdrawal. The current policy names Estève for website administration. The webshop’s billing details alone do not identify the controller for this mailing.
2. Read both linked privacy pages as a subscriber. Check the actual providers and where the address, choice and dated history are kept. The policy currently describes Resend for purchase, assessment and dashboard emails. If it delivers these confirmations or newsletters, reconcile the provider wording. Check the actual retention of marketing records and withdrawal evidence against the published policy. Resolve material differences before activation.
3. Keep the approved inbox as the only rehearsal address. Confirm that only it receives the private confirmation link. In the one-inbox rehearsal, the separate receipt goes to the same test inbox and contains no private link or token. Verify a human can handle a request received at the public contact address. The owner’s private consent history is the evidence for the individual choice.
4. Record the owner’s actual decision about these exact texts. For public activation, the owner uses the notice publisher to store the purpose, version, English, French and a real review reference. The publisher requires a unique request ID. Check that the active notice returns the stored identifier, version and both texts before opening the form. A file in Git or a draft on the owner screen does not activate a notice.

### Draft provider entry for the linked privacy pages

The following replacement for the existing Resend entry is for owner review after checking that the live setup uses Resend for both newsletter confirmations and newsletters. If verification establishes only one use, include only that use in the entry.

**English.** Resend delivers emails about purchases, assessment results and dashboards. For the newsletter, we use Resend to send confirmation links to people who ask to subscribe and newsletters to people who have confirmed their choice.

**Français.** Resend envoie les e-mails relatifs aux achats, aux résultats des évaluations et aux tableaux de bord. Pour notre lettre d’information, nous utilisons Resend pour envoyer un lien de confirmation aux personnes qui demandent à s’inscrire, puis la lettre aux personnes qui ont confirmé leur choix.

## Owner's one-inbox rehearsal

This is a release candidate. Keep the existing owner search and website passkey enabled. The single-inbox test has its own notice and manual message review. The public signup route, general privacy workflow and background mail worker stay closed in this mode. The test address stays blocked from campaign sending after a test confirmation and after the rehearsal is switched off.

### Before using the real inbox

1. Review the exact release and its recovery point. Use the existing owner screen to check the approved address still has one matching contact. The pilot refuses to overwrite an existing confirmed real choice or create a missing contact. If the starting record differs from the previously observed one, review it.
2. Stage `PRIVACY_REHEARSAL_INBOX` privately with the approved address. Leave both existing owner settings enabled. Keep `PRIVACY_WORKFLOWS_ENABLED`, `PRIVACY_WORKER_ENABLED` and `PRIVACY_MAIL_SENDING_ENABLED` unset or false. Start with `PRIVACY_REHEARSAL_MAIL_ENABLED` unset or false.
3. Check that the confirmation key, unsubscribe signing secret, canonical public origin, From, Reply-To and Resend connection are ready. Verify the effective sending domain, reply handling and available quota without copying any credentials into evidence. Enable manual rehearsal mail only for the authorised one-address exercise. No worker is needed. A message accepted by Resend still needs an inbox check.
4. Sign in with the existing passkey. Open **RoPA → One-inbox test**. Review the bilingual text, then choose **Activate this wording for the test inbox**. This creates a separate test notice. The controller, provider and retention wording still need review for public use.

| Owner or subscriber action | What to check |
| --- | --- |
| Open the test form from RoPA, tick the empty box and request confirmation | The owner sees a pending test entry. Registration alone sends nothing. Refresh the panel and review the private confirmation. |
| Send the reviewed confirmation to the test inbox | Only the configured inbox receives the private link. A separate receipt can be reviewed and sent to that same inbox. Its text contains no private link. Check that each expected message arrives. |
| Open the private link, then press Confirm | Opening leaves the pending state intact. Confirming creates a dated entry labelled “One-inbox test” in Consent history. Neither A nor B can send to the test address. |
| Follow the unsubscribe link from the confirmation result, then confirm withdrawal | Opening the link leaves the choice intact. Confirming records the withdrawal date. Check that the earlier confirmation is still visible. |
| Return to the test form in RoPA and opt in again | A fresh confirmation records a later date. The owner history keeps the earlier withdrawal and the later grant. Both are test evidence. The address remains outside both campaign variants. |
| Close the rehearsal | Turn off the rehearsal mail setting and remove the private rehearsal inbox setting. Verify the extra tab disappears, the normal passkey still opens RoPA and the historical dates remain. The campaign exclusion persists. |

Keep timestamps, notice version and outcomes in S06. Keep private links and individual evidence in the owner view. The reply-based withdrawal, service-email delivery, actual campaign lists and owner acceptance remain separate launch checks. A future release that admits the test address to marketing requires a deliberate review of its exclusion and real permission.

The website's [privacy pages](../../shared/policy-pages.ts), [notice schema](../../shared/privacy-workflows.ts), [preference routes](../../server/privacy-workflow-routes.ts), [unsubscribe route](../../server/email-preference-routes.ts) and [PRD](../PRD.md) give the implementation and wording context.
