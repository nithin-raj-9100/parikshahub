CREATE TABLE IF NOT EXISTS exams (
  id text PRIMARY KEY,
  name text NOT NULL,
  exam_date date NOT NULL
);

CREATE TABLE IF NOT EXISTS districts (
  id text PRIMARY KEY,
  name text NOT NULL
);

CREATE TABLE IF NOT EXISTS centres (
  id text PRIMARY KEY,
  district_id text NOT NULL,
  code text NOT NULL UNIQUE,
  name text NOT NULL,
  status text NOT NULL DEFAULT 'active'
);
CREATE INDEX IF NOT EXISTS centres_district_idx ON centres (district_id);

CREATE TABLE IF NOT EXISTS centre_shift_capacity (
  centre_id text NOT NULL,
  shift_id integer NOT NULL,
  total_seats integer NOT NULL,
  ground_floor_seats integer NOT NULL DEFAULT 0,
  scribe_seats integer NOT NULL DEFAULT 0,
  allocated_total integer NOT NULL DEFAULT 0,
  allocated_gf integer NOT NULL DEFAULT 0,
  allocated_scribe integer NOT NULL DEFAULT 0,
  PRIMARY KEY (centre_id, shift_id)
);

CREATE TABLE IF NOT EXISTS allocation_runs (
  id uuid PRIMARY KEY,
  exam_id text NOT NULL,
  status text NOT NULL DEFAULT 'queued',
  input_hash text,
  checksum text,
  allocated integer NOT NULL DEFAULT 0,
  unallocated integer NOT NULL DEFAULT 0,
  stats jsonb NOT NULL DEFAULT '{}'::jsonb,
  error text,
  started_at timestamptz,
  finished_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS allocation_runs_exam_idx ON allocation_runs (exam_id, created_at DESC);

CREATE TABLE IF NOT EXISTS seat_allocations (
  id uuid PRIMARY KEY,
  run_id uuid NOT NULL,
  candidate_id uuid NOT NULL,
  application_id uuid NOT NULL,
  centre_id text NOT NULL,
  shift_id integer NOT NULL,
  seat_type text NOT NULL DEFAULT 'general',
  status text NOT NULL DEFAULT 'active',
  out_of_preference boolean NOT NULL DEFAULT false,
  allocated_at timestamptz NOT NULL DEFAULT now(),
  superseded_at timestamptz
);
CREATE UNIQUE INDEX IF NOT EXISTS seat_allocations_one_active_uq
  ON seat_allocations (candidate_id) WHERE status = 'active';
CREATE INDEX IF NOT EXISTS seat_allocations_run_idx ON seat_allocations (run_id);
CREATE INDEX IF NOT EXISTS seat_allocations_centre_idx ON seat_allocations (centre_id, shift_id) WHERE status = 'active';

CREATE TABLE IF NOT EXISTS centre_cancellations (
  id uuid PRIMARY KEY,
  exam_id text NOT NULL,
  centre_id text NOT NULL,
  shift_id integer,
  reason text NOT NULL,
  status text NOT NULL DEFAULT 'pending',
  affected integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz
);
