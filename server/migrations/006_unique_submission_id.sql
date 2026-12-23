-- Enforce idempotent enquiry submissions when a submission_id is provided.
-- Partial index keeps NULL submission_id backwards compatible for callers that omit it.
CREATE UNIQUE INDEX IF NOT EXISTS idx_leads_submission_id
  ON leads(submission_id)
  WHERE submission_id IS NOT NULL;
