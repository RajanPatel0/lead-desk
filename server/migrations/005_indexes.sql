-- Covering index for note counts/lookups per lead, and index for recent-first lead queries and IST date windows.
CREATE INDEX IF NOT EXISTS idx_notes_lead_id ON notes(lead_id);
CREATE INDEX IF NOT EXISTS idx_leads_created_at ON leads(created_at DESC);
