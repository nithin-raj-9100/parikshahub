CREATE TABLE IF NOT EXISTS revision_lookup (
  revision_id uuid PRIMARY KEY,
  exam_id text NOT NULL,
  revision_no integer NOT NULL,
  status text NOT NULL,
  reason text NOT NULL,
  visible_at timestamptz NOT NULL,
  merit_hash text NOT NULL,
  total integer NOT NULL DEFAULT 0,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS result_lookup (
  revision_id uuid NOT NULL,
  candidate_id uuid NOT NULL,
  rank integer,
  normalised numeric(8,2),
  raw_score numeric(8,2),
  wrong integer,
  post_id text,
  department_id text,
  selected boolean NOT NULL DEFAULT false,
  PRIMARY KEY (revision_id, candidate_id)
);
CREATE INDEX IF NOT EXISTS result_lookup_rank_idx ON result_lookup (revision_id, rank);

CREATE TABLE IF NOT EXISTS merit_lookup (
  revision_id uuid NOT NULL,
  rank integer NOT NULL,
  candidate_id uuid NOT NULL,
  post_id text,
  department_id text,
  normalised numeric(8,2),
  PRIMARY KEY (revision_id, rank)
);

CREATE TABLE IF NOT EXISTS explanations (
  revision_id uuid NOT NULL,
  candidate_id uuid NOT NULL,
  payload jsonb NOT NULL,
  PRIMARY KEY (revision_id, candidate_id)
);

CREATE TABLE IF NOT EXISTS card_lookup (
  candidate_id uuid NOT NULL,
  exam_id text NOT NULL,
  card_id uuid,
  version integer,
  status text NOT NULL,
  centre_id text,
  shift_id integer,
  object_key text,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (candidate_id, exam_id)
);

CREATE TABLE IF NOT EXISTS qr_lookup (
  card_id uuid PRIMARY KEY,
  candidate_id uuid NOT NULL,
  exam_id text NOT NULL,
  centre_id text,
  shift_id integer,
  version integer,
  status text NOT NULL,
  reason text,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS event_log (
  id bigserial PRIMARY KEY,
  event_id text NOT NULL UNIQUE,
  type text NOT NULL,
  version integer NOT NULL,
  producer text NOT NULL,
  aggregate_id text NOT NULL,
  payload jsonb NOT NULL,
  occurred_at timestamptz NOT NULL,
  received_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS event_log_type_idx ON event_log (type, id);

CREATE TABLE IF NOT EXISTS projection_checkpoints (
  name text PRIMARY KEY,
  last_event_id text,
  updated_at timestamptz NOT NULL DEFAULT now()
);
