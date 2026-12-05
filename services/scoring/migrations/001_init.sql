CREATE TABLE IF NOT EXISTS departments (
  id text PRIMARY KEY,
  code text NOT NULL UNIQUE,
  name text NOT NULL
);

CREATE TABLE IF NOT EXISTS posts (
  id text PRIMARY KEY,
  department_id text NOT NULL,
  title text NOT NULL,
  vacancy_count integer NOT NULL
);
CREATE INDEX IF NOT EXISTS posts_department_idx ON posts (department_id);

CREATE TABLE IF NOT EXISTS answer_keys (
  id uuid PRIMARY KEY,
  exam_id text NOT NULL,
  shift_id integer NOT NULL,
  version_no integer NOT NULL,
  status text NOT NULL DEFAULT 'draft',
  reason text,
  created_at timestamptz NOT NULL DEFAULT now(),
  activated_at timestamptz,
  UNIQUE (exam_id, shift_id, version_no)
);

CREATE TABLE IF NOT EXISTS answer_key_items (
  key_id uuid NOT NULL,
  question_no integer NOT NULL,
  correct_options jsonb NOT NULL,
  dropped boolean NOT NULL DEFAULT false,
  PRIMARY KEY (key_id, question_no)
);

CREATE TABLE IF NOT EXISTS key_releases (
  id uuid PRIMARY KEY,
  exam_id text NOT NULL,
  version_no integer NOT NULL,
  status text NOT NULL DEFAULT 'draft',
  reason text,
  created_at timestamptz NOT NULL DEFAULT now(),
  activated_at timestamptz,
  UNIQUE (exam_id, version_no)
);

CREATE TABLE IF NOT EXISTS key_release_items (
  release_id uuid NOT NULL,
  shift_id integer NOT NULL,
  key_id uuid NOT NULL,
  PRIMARY KEY (release_id, shift_id)
);

CREATE TABLE IF NOT EXISTS objections (
  id uuid PRIMARY KEY,
  candidate_id uuid NOT NULL,
  application_id uuid NOT NULL,
  exam_id text NOT NULL,
  shift_id integer NOT NULL,
  question_no integer NOT NULL,
  key_id uuid NOT NULL,
  reason text NOT NULL,
  status text NOT NULL DEFAULT 'pending_payment',
  payment_id uuid,
  refund_id uuid,
  decision_reason text,
  decided_by text,
  created_at timestamptz NOT NULL DEFAULT now(),
  decided_at timestamptz,
  UNIQUE (candidate_id, key_id, question_no)
);
CREATE INDEX IF NOT EXISTS objections_exam_idx ON objections (exam_id, status);

CREATE TABLE IF NOT EXISTS scoring_runs (
  id uuid PRIMARY KEY,
  exam_id text NOT NULL,
  key_release_id uuid NOT NULL,
  reason text NOT NULL,
  status text NOT NULL DEFAULT 'running',
  total integer NOT NULL DEFAULT 0,
  scored integer NOT NULL DEFAULT 0,
  failed integer NOT NULL DEFAULT 0,
  checksum text,
  started_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz
);

CREATE TABLE IF NOT EXISTS score_facts (
  id uuid PRIMARY KEY,
  sheet_id uuid NOT NULL,
  candidate_id uuid NOT NULL,
  shift_id integer NOT NULL,
  key_id uuid NOT NULL,
  image_sha256 text,
  outcomes jsonb NOT NULL,
  correct integer NOT NULL,
  wrong integer NOT NULL,
  blank integer NOT NULL,
  dropped integer NOT NULL,
  raw_score numeric(8,2) NOT NULL,
  scoring_run_id uuid,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS score_facts_sheet_key_uq ON score_facts (sheet_id, key_id);
CREATE INDEX IF NOT EXISTS score_facts_candidate_idx ON score_facts (candidate_id);
CREATE INDEX IF NOT EXISTS score_facts_shift_idx ON score_facts (shift_id);

CREATE TABLE IF NOT EXISTS current_scores (
  candidate_id uuid PRIMARY KEY,
  score_fact_id uuid NOT NULL,
  key_id uuid NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS normalisation_versions (
  id uuid PRIMARY KEY,
  exam_id text NOT NULL,
  key_release_id uuid NOT NULL,
  version_no integer NOT NULL,
  status text NOT NULL DEFAULT 'active',
  stats jsonb NOT NULL,
  reason text,
  created_at timestamptz NOT NULL DEFAULT now(),
  activated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (exam_id, key_release_id, version_no)
);

CREATE TABLE IF NOT EXISTS normalised_scores (
  normalisation_id uuid NOT NULL,
  candidate_id uuid NOT NULL,
  shift_id integer NOT NULL,
  raw_score numeric(8,2) NOT NULL,
  normalised numeric(8,2) NOT NULL,
  PRIMARY KEY (normalisation_id, candidate_id)
);

CREATE TABLE IF NOT EXISTS result_revisions (
  id uuid PRIMARY KEY,
  exam_id text NOT NULL,
  revision_no integer NOT NULL,
  status text NOT NULL DEFAULT 'prepared',
  reason text NOT NULL,
  visible_at timestamptz NOT NULL,
  merit_hash text NOT NULL,
  normalisation_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  published_at timestamptz,
  UNIQUE (exam_id, revision_no)
);

CREATE TABLE IF NOT EXISTS result_entries (
  revision_id uuid NOT NULL,
  candidate_id uuid NOT NULL,
  rank integer,
  normalised numeric(8,2),
  raw_score numeric(8,2),
  wrong integer,
  dob date,
  application_no text,
  post_id text,
  department_id text,
  selected boolean NOT NULL DEFAULT false,
  PRIMARY KEY (revision_id, candidate_id)
);
CREATE INDEX IF NOT EXISTS result_entries_rank_idx ON result_entries (revision_id, rank);
CREATE INDEX IF NOT EXISTS result_entries_post_idx ON result_entries (revision_id, post_id, rank);

CREATE TABLE IF NOT EXISTS candidate_meta (
  candidate_id uuid PRIMARY KEY,
  application_no text NOT NULL,
  name text NOT NULL,
  dob date NOT NULL,
  post_id text NOT NULL,
  department_id text,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS exam_sheet_stats (
  exam_id text PRIMARY KEY,
  expected integer NOT NULL DEFAULT 0,
  received integer NOT NULL DEFAULT 0,
  review_pending integer NOT NULL DEFAULT 0,
  corrupt integer NOT NULL DEFAULT 0,
  scored integer NOT NULL DEFAULT 0,
  absent integer NOT NULL DEFAULT 0,
  void integer NOT NULL DEFAULT 0,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS workflows (
  id uuid PRIMARY KEY,
  kind text NOT NULL,
  exam_id text NOT NULL,
  status text NOT NULL DEFAULT 'running',
  step text NOT NULL,
  context jsonb NOT NULL DEFAULT '{}'::jsonb,
  attempts integer NOT NULL DEFAULT 0,
  last_error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE OR REPLACE FUNCTION pariksha_forbid_published_mutation()
RETURNS trigger AS $$
DECLARE rev uuid;
BEGIN
  IF TG_OP = 'DELETE' THEN rev := OLD.revision_id; ELSE rev := NEW.revision_id; END IF;
  IF EXISTS (SELECT 1 FROM result_revisions WHERE id = rev AND status = 'published') THEN
    RAISE EXCEPTION 'published result entries are immutable';
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS result_entries_immutable ON result_entries;
CREATE TRIGGER result_entries_immutable
BEFORE UPDATE OR DELETE ON result_entries
FOR EACH ROW EXECUTE FUNCTION pariksha_forbid_published_mutation();
