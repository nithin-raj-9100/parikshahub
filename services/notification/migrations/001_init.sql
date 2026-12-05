CREATE TABLE IF NOT EXISTS notifications (
  id uuid PRIMARY KEY,
  candidate_id uuid NOT NULL,
  kind text NOT NULL,
  subject_id text NOT NULL,
  revision_id uuid NOT NULL,
  visible_at timestamptz NOT NULL,
  payload jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (candidate_id, kind, subject_id, revision_id)
);
CREATE INDEX IF NOT EXISTS notifications_visible_idx ON notifications (visible_at);
CREATE INDEX IF NOT EXISTS notifications_candidate_idx ON notifications (candidate_id, created_at DESC);

CREATE TABLE IF NOT EXISTS deliveries (
  id uuid PRIMARY KEY,
  notification_id uuid NOT NULL,
  candidate_id uuid NOT NULL,
  channel text NOT NULL,
  dedupe_key text NOT NULL UNIQUE,
  status text NOT NULL DEFAULT 'pending',
  attempts integer NOT NULL DEFAULT 0,
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  provider_message_id text,
  last_error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  delivered_at timestamptz
);
CREATE INDEX IF NOT EXISTS deliveries_status_idx ON deliveries (status, next_attempt_at);
CREATE INDEX IF NOT EXISTS deliveries_notification_idx ON deliveries (notification_id);

CREATE TABLE IF NOT EXISTS departments (
  id text PRIMARY KEY,
  code text NOT NULL UNIQUE,
  name text NOT NULL,
  endpoint_url text,
  secret text NOT NULL
);

CREATE TABLE IF NOT EXISTS department_notifications (
  id uuid PRIMARY KEY,
  department_id text NOT NULL,
  kind text NOT NULL,
  revision_id uuid NOT NULL,
  payload jsonb NOT NULL,
  signature text NOT NULL,
  status text NOT NULL DEFAULT 'pending',
  attempts integer NOT NULL DEFAULT 0,
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now(),
  delivered_at timestamptz,
  UNIQUE (department_id, kind, revision_id)
);
CREATE INDEX IF NOT EXISTS department_notifications_status_idx
  ON department_notifications (status, next_attempt_at);
