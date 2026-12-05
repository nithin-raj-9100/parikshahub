CREATE SEQUENCE IF NOT EXISTS application_no_seq START 1;

CREATE TABLE IF NOT EXISTS applications (
  id uuid PRIMARY KEY,
  candidate_id uuid NOT NULL,
  exam_id text NOT NULL,
  application_no text NOT NULL,
  post_id text NOT NULL,
  department_id text,
  name text NOT NULL,
  dob date NOT NULL,
  phone text,
  status text NOT NULL DEFAULT 'draft',
  fee_status text NOT NULL DEFAULT 'pending',
  waiver_status text NOT NULL DEFAULT 'none',
  accessibility text NOT NULL DEFAULT 'none',
  scribe boolean NOT NULL DEFAULT false,
  photo_key text,
  photo_hash text,
  submitted_at_us bigint,
  confirmation_seq bigint,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (application_no),
  UNIQUE (candidate_id, exam_id)
);
CREATE INDEX IF NOT EXISTS applications_exam_status_idx ON applications (exam_id, status);
CREATE INDEX IF NOT EXISTS applications_confirmation_idx ON applications (exam_id, confirmation_seq);

CREATE TABLE IF NOT EXISTS application_preferences (
  application_id uuid NOT NULL,
  rank integer NOT NULL,
  district_id text NOT NULL,
  PRIMARY KEY (application_id, rank)
);

CREATE TABLE IF NOT EXISTS waivers (
  id uuid PRIMARY KEY,
  application_id uuid NOT NULL,
  status text NOT NULL,
  reason text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS waivers_application_idx ON waivers (application_id);
