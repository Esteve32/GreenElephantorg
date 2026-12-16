CREATE TABLE IF NOT EXISTS webshop_payment_intents (
  payment_intent_id text PRIMARY KEY,
  livemode boolean NOT NULL,
  kind text NOT NULL,
  product text NOT NULL,
  amount integer NOT NULL,
  currency text NOT NULL,
  created_at timestamp NOT NULL DEFAULT now(),
  CONSTRAINT webshop_payment_intent_kind CHECK (kind IN ('coaching', 'satellitescan', 'portal_subscription')),
  CONSTRAINT webshop_payment_intent_amount CHECK (amount > 0),
  CONSTRAINT webshop_payment_intent_currency CHECK (currency ~ '^[a-z]{3}$')
);
