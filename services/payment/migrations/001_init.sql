CREATE TABLE IF NOT EXISTS payment_intents (
  id uuid PRIMARY KEY,
  application_id uuid NOT NULL,
  candidate_id uuid NOT NULL,
  purpose text NOT NULL,
  subject_id text,
  amount_paise integer NOT NULL,
  status text NOT NULL DEFAULT 'created',
  idempotency_key text NOT NULL UNIQUE,
  provider_intent_id text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS payment_intents_status_idx ON payment_intents (status, created_at);
CREATE INDEX IF NOT EXISTS payment_intents_application_idx ON payment_intents (application_id);

CREATE TABLE IF NOT EXISTS payment_events (
  provider_event_id text PRIMARY KEY,
  intent_id uuid NOT NULL,
  status text NOT NULL,
  payload jsonb NOT NULL,
  received_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS payments (
  id uuid PRIMARY KEY,
  intent_id uuid NOT NULL UNIQUE,
  application_id uuid NOT NULL,
  candidate_id uuid NOT NULL,
  purpose text NOT NULL,
  subject_id text,
  amount_paise integer NOT NULL,
  provider_payment_id text NOT NULL UNIQUE,
  status text NOT NULL DEFAULT 'succeeded',
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS payments_one_success_uq
  ON payments (application_id, purpose, COALESCE(subject_id, ''))
  WHERE status = 'succeeded';

CREATE TABLE IF NOT EXISTS refunds (
  id uuid PRIMARY KEY,
  objection_id text NOT NULL UNIQUE,
  payment_id uuid NOT NULL,
  candidate_id uuid NOT NULL,
  amount_paise integer NOT NULL,
  status text NOT NULL DEFAULT 'pending',
  provider_refund_id text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS refunds_status_idx ON refunds (status, created_at);
