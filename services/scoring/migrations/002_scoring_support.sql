CREATE TABLE IF NOT EXISTS attendance_current (
  candidate_id uuid PRIMARY KEY,
  status text NOT NULL,
  effective_at timestamptz NOT NULL,
  source_seq integer NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS sheet_dispositions (
  sheet_id uuid PRIMARY KEY,
  exam_id text NOT NULL,
  candidate_id uuid NOT NULL,
  shift_id integer NOT NULL,
  status text NOT NULL,
  score_fact_id uuid,
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS sheet_dispositions_candidate_idx ON sheet_dispositions (candidate_id);

ALTER TABLE result_entries ADD COLUMN IF NOT EXISTS post_rank integer;

CREATE TABLE IF NOT EXISTS scoring_run_items (
  run_id uuid NOT NULL,
  sheet_id uuid NOT NULL,
  status text NOT NULL DEFAULT 'pending',
  PRIMARY KEY (run_id, sheet_id)
);
CREATE INDEX IF NOT EXISTS scoring_run_items_status_idx ON scoring_run_items (run_id, status);
