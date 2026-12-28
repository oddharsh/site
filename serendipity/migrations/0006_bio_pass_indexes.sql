-- The bio passes (askOwedBios in serendipity.ts) read never-asked bios and
-- each pass's oldest answers through these, where one sorted join of the whole
-- pool read 42,255 D1 rows a call on 2026-12-11. serendipity.ts, companies.ts
-- and roles.ts carry the same statements and run them on first use; a contract
-- test holds them equal.
CREATE INDEX IF NOT EXISTS idx_attendees_bio ON attendees(id, bio_short) WHERE bio_short IS NOT NULL AND trim(bio_short) <> '';
CREATE INDEX IF NOT EXISTS idx_attendee_companies_stamp ON attendee_companies(extracted_at);
CREATE INDEX IF NOT EXISTS idx_attendee_roles_stamp ON attendee_roles(classified_at);
