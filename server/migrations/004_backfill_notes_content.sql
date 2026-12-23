-- Migration 003 used `WHERE content IS NOT NULL`, so existing rows were never backfilled.
-- Copy `body` into `content` only where `content` is still NULL.
UPDATE notes SET content = body WHERE content IS NULL;
