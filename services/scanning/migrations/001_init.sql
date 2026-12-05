CREATE TABLE IF NOT EXISTS hubs (
  id text PRIMARY KEY,
  name text NOT NULL
);

CREATE TABLE IF NOT EXISTS scan_batches (
  id uuid PRIMARY KEY,
  hub_id text NOT NULL,
  exam_id text NOT NULL,
  centre_id text NOT NULL,
  shift_id integer NOT NULL,
  batch_no text NOT NULL,
  manifest_sha256 text NOT NULL,
  expected_sheets integer NOT NULL,
  received_sheets integer NOT NULL DEFAULT 0,
  status text NOT NULL DEFAULT 'open',
  created_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz
);
CREATE UNIQUE INDEX IF NOT EXISTS scan_batches_hub_batch_uq ON scan_batches (hub_id, batch_no);
CREATE UNIQUE INDEX IF NOT EXISTS scan_batches_hub_manifest_uq ON scan_batches (hub_id, manifest_sha256);
CREATE INDEX IF NOT EXISTS scan_batches_exam_idx ON scan_batches (exam_id, status);

CREATE TABLE IF NOT EXISTS sheets (
  id uuid PRIMARY KEY,
  batch_id uuid NOT NULL,
  sheet_serial text NOT NULL,
  candidate_id uuid NOT NULL,
  shift_id integer NOT NULL,
  image_key text,
  image_sha256 text,
  status text NOT NULL DEFAULT 'uploaded',
  readable boolean NOT NULL DEFAULT true,
  answers jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS sheets_batch_serial_uq ON sheets (batch_id, sheet_serial);
CREATE UNIQUE INDEX IF NOT EXISTS sheets_serial_shift_uq ON sheets (sheet_serial, shift_id);
CREATE INDEX IF NOT EXISTS sheets_batch_idx ON sheets (batch_id);
CREATE INDEX IF NOT EXISTS sheets_status_idx ON sheets (status);

CREATE TABLE IF NOT EXISTS attendance_facts (
  id uuid PRIMARY KEY,
  centre_id text NOT NULL,
  shift_id integer NOT NULL,
  candidate_id uuid NOT NULL,
  status text NOT NULL,
  effective_at timestamptz NOT NULL,
  source_seq integer NOT NULL,
  received_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS attendance_facts_uq
  ON attendance_facts (centre_id, shift_id, candidate_id, source_seq);

CREATE TABLE IF NOT EXISTS attendance_current (
  centre_id text NOT NULL,
  shift_id integer NOT NULL,
  candidate_id uuid NOT NULL,
  status text NOT NULL,
  effective_at timestamptz NOT NULL,
  source_seq integer NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (centre_id, shift_id, candidate_id)
);

CREATE TABLE IF NOT EXISTS review_queue (
  sheet_id uuid PRIMARY KEY,
  reason text NOT NULL,
  status text NOT NULL DEFAULT 'open',
  resolved_by text,
  resolved_at timestamptz,
  resolution jsonb
);
CREATE INDEX IF NOT EXISTS review_queue_status_idx ON review_queue (status);
