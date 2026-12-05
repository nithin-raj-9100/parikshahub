CREATE TABLE IF NOT EXISTS card_runs (
  id uuid PRIMARY KEY,
  exam_id text NOT NULL,
  kind text NOT NULL DEFAULT 'bulk',
  status text NOT NULL DEFAULT 'queued',
  total integer NOT NULL DEFAULT 0,
  completed integer NOT NULL DEFAULT 0,
  failed integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz
);
CREATE INDEX IF NOT EXISTS card_runs_exam_idx ON card_runs (exam_id, created_at DESC);

CREATE TABLE IF NOT EXISTS card_run_items (
  run_id uuid NOT NULL,
  candidate_id uuid NOT NULL,
  status text NOT NULL DEFAULT 'pending',
  card_id uuid,
  attempts integer NOT NULL DEFAULT 0,
  last_error text,
  PRIMARY KEY (run_id, candidate_id)
);
CREATE INDEX IF NOT EXISTS card_run_items_status_idx ON card_run_items (run_id, status);

CREATE TABLE IF NOT EXISTS admit_cards (
  id uuid PRIMARY KEY,
  candidate_id uuid NOT NULL,
  exam_id text NOT NULL,
  application_id uuid NOT NULL,
  centre_id text NOT NULL,
  shift_id integer NOT NULL,
  version integer NOT NULL,
  status text NOT NULL DEFAULT 'ready',
  object_key text NOT NULL,
  sha256 text NOT NULL,
  photo_hash text,
  qr_token text NOT NULL,
  generation_run_id uuid,
  issued_at timestamptz NOT NULL DEFAULT now(),
  superseded_at timestamptz
);
CREATE UNIQUE INDEX IF NOT EXISTS admit_cards_one_ready_uq
  ON admit_cards (candidate_id, exam_id) WHERE status = 'ready';
CREATE UNIQUE INDEX IF NOT EXISTS admit_cards_version_uq
  ON admit_cards (candidate_id, exam_id, version);
CREATE INDEX IF NOT EXISTS admit_cards_candidate_idx ON admit_cards (candidate_id, exam_id, issued_at DESC);
