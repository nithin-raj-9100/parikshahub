ALTER TABLE seat_allocations ADD COLUMN IF NOT EXISTS exam_id text;
CREATE INDEX IF NOT EXISTS seat_allocations_exam_idx ON seat_allocations (exam_id, status);
ALTER TABLE allocation_runs ADD COLUMN IF NOT EXISTS kind text NOT NULL DEFAULT 'full';
