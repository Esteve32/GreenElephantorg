/** Fixed bilingual wording for the one-inbox rehearsal. */
export const pilotMarketingNotice = {
  purpose: 'marketing_updates',
  noticeVersion: 'marketing-updates-2026-12-16-v1',
  english: "Green Elephant will use your email address to send you practical tips on AI and communication, and invitations to workshops, including paid training. These emails are optional. To start or restart them, tick the box. We’ll email you a private link. Open it and choose “Confirm my subscription”. You can stop these emails at any time using the unsubscribe link in a newsletter or by writing to Estève at esteve@greenelephant.org. We keep a dated record of your choice and the notice version. You can receive receipts and messages needed for a service you request with either choice. Read our privacy information at https://greenelephant.org/privacy.",
  french: "Green Elephant utilisera votre adresse e-mail pour vous envoyer des conseils pratiques sur l’IA et la communication, ainsi que des invitations à des ateliers, dont des formations payantes. Ces e-mails sont facultatifs. Pour vous inscrire ou vous réinscrire, cochez la case. Vous recevrez un lien privé par e-mail. Ouvrez-le et choisissez « Confirmer mon inscription ». Vous pouvez vous désinscrire à tout moment par le lien de désinscription dans la lettre d’information ou en écrivant à Estève à l’adresse esteve@greenelephant.org. Nous enregistrons la date de votre choix et la version de cette notice. Quel que soit votre choix, vous pouvez recevoir les reçus et les messages nécessaires au service demandé. Pour savoir comment nous traitons vos données, consultez https://greenelephant.org/fr/privacy.",
} as const;

export type PilotJobKind = 'confirmation' | 'confirmation_receipt';
export interface PilotJob {
  id: string;
  kind: PilotJobKind;
  state: string;
}
export interface PilotStatus {
  active: boolean;
  mailEnabled: boolean;
  jobs: PilotJob[];
}
export interface PilotReview {
  id: string;
  kind: PilotJobKind;
  version: number;
  fingerprint: string;
  to: string;
  from: string;
  replyTo: string;
  subject: string;
  text: string;
}
