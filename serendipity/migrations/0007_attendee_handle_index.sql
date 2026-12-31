-- lookup_handles (mcpLookupHandles in mcp-tools.ts) matches X handles through
-- this, where the same key unindexed scanned all 26,795 attendees a call on
-- 2026-12-19. mcp-tools.ts carries the same statement and runs it on first
-- use; a contract test holds them equal.
CREATE INDEX IF NOT EXISTS idx_attendees_handle ON attendees(lower(ltrim(trim(twitter_handle), '@'))) WHERE twitter_handle IS NOT NULL;
