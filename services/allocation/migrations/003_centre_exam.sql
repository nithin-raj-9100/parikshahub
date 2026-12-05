ALTER TABLE centres ADD COLUMN IF NOT EXISTS exam_id text;
ALTER TABLE centre_shift_capacity ADD COLUMN IF NOT EXISTS exam_id text;
UPDATE centres SET exam_id = 'exam-demo' WHERE exam_id IS NULL AND id LIKE 'centre-%';
UPDATE centre_shift_capacity SET exam_id = 'exam-demo' WHERE exam_id IS NULL;
CREATE INDEX IF NOT EXISTS centres_exam_idx ON centres (exam_id, status);
CREATE INDEX IF NOT EXISTS centre_shift_capacity_exam_idx ON centre_shift_capacity (exam_id);
