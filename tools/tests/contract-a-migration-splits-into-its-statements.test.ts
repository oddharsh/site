// ── a migration splits into its statements ──────────────────────────────────
// browser:check and minify:diff seed D1 by running a migration file as one
// batch, one prepare() per statement (tools/lib/sql-statements.ts). The files
// put semicolons inside comments ("visitor-written; the rest is observed"), so
// a split on every semicolon would hand D1 half a comment as SQL. These pin the
// split of every migration in the tree, and the quoting rules it rests on.
import { readdirSync, readFileSync } from "node:fs";
import { ROOT, assert, test } from "./contract-shared.ts";
import { sqlStatements } from "../lib/sql-statements.ts";

const MIGRATION_DIRS = ["migrations", "serendipity/migrations"];

// Each statement with its comments dropped and its whitespace folded, cut at
// the first parenthesis: enough to name it without restating the schema.
const head = (statement: string) =>
  statement
    .split("\n")
    .filter((line) => !line.trim().startsWith("--"))
    .join(" ")
    .replace(/\s+/g, " ")
    .trim()
    .split("(")[0]
    .trim();

const split = (file: string) => sqlStatements(readFileSync(new URL(file, ROOT), "utf8")).map(head);

test("every migration splits into the statements it declares", () => {
  assert.deepEqual(split("migrations/0001_webmentions.sql"), [
    "CREATE TABLE IF NOT EXISTS webmentions",
    "CREATE INDEX IF NOT EXISTS webmentions_status_approved ON webmentions",
    "CREATE TABLE IF NOT EXISTS webmentions_sent",
  ]);
  assert.deepEqual(split("migrations/0002_pixel_peeper.sql"), [
    "CREATE TABLE IF NOT EXISTS pixel_peeper_tally",
    "INSERT OR IGNORE INTO pixel_peeper_tally",
    "CREATE TABLE IF NOT EXISTS pixel_peeper_runs",
  ]);
  assert.deepEqual(split("migrations/0003_guestbook.sql"), ["CREATE TABLE IF NOT EXISTS guestbook"]);
  assert.deepEqual(split("serendipity/migrations/0001_init.sql"), [
    "CREATE TABLE IF NOT EXISTS settings",
    "CREATE TABLE IF NOT EXISTS events",
    "CREATE TABLE IF NOT EXISTS attendees",
    "CREATE TABLE IF NOT EXISTS event_attendees",
    "CREATE TABLE IF NOT EXISTS enrichments",
    "CREATE TABLE IF NOT EXISTS contributors",
    "CREATE TABLE IF NOT EXISTS user_cookies",
    "CREATE TABLE IF NOT EXISTS event_contributions",
    "CREATE INDEX IF NOT EXISTS idx_ea_event ON event_attendees",
    "CREATE INDEX IF NOT EXISTS idx_ea_attendee ON event_attendees",
    "CREATE INDEX IF NOT EXISTS idx_events_start ON events",
  ]);
  assert.deepEqual(split("serendipity/migrations/0002_desc_synced_at.sql"), ["ALTER TABLE events ADD COLUMN desc_synced_at TEXT"]);
  assert.deepEqual(split("serendipity/migrations/0003_event_tags.sql"), ["CREATE TABLE IF NOT EXISTS event_tags"]);
  assert.deepEqual(split("serendipity/migrations/0004_attendee_companies.sql"), ["CREATE TABLE IF NOT EXISTS attendee_companies"]);
  assert.deepEqual(split("serendipity/migrations/0005_attendee_roles.sql"), ["CREATE TABLE IF NOT EXISTS attendee_roles"]);
});

test("a migration added later still splits into whole statements", () => {
  for (const dir of MIGRATION_DIRS) {
    for (const file of readdirSync(new URL(`${dir}/`, ROOT)).filter((f) => f.endsWith(".sql"))) {
      for (const statement of split(`${dir}/${file}`)) {
        assert.match(statement, /^(CREATE|ALTER|INSERT|UPDATE|DELETE|DROP) /, `${dir}/${file}: ${statement}`);
        assert.ok(!statement.endsWith(";"), `${dir}/${file}: ${statement}`);
      }
    }
  }
});

test("a semicolon inside a string, an identifier or a comment ends no statement", () => {
  const sql = "SELECT 'a;b'; SELECT \"x;y\" -- c;d\n; /* e;f */ SELECT [g;h]; SELECT 'it''s;'";
  assert.deepEqual(sqlStatements(sql), ["SELECT 'a;b'", 'SELECT "x;y" -- c;d', "/* e;f */ SELECT [g;h]", "SELECT 'it''s;'"]);
});

test("a last statement keeps without its semicolon, and a comment alone after it is dropped", () => {
  assert.deepEqual(sqlStatements("CREATE TABLE a (x); CREATE TABLE b (y)"), ["CREATE TABLE a (x)", "CREATE TABLE b (y)"]);
  assert.deepEqual(sqlStatements("CREATE TABLE a (x);\n-- trailing; note\n"), ["CREATE TABLE a (x)"]);
});

test("a trigger body and an unclosed quote are refused rather than split", () => {
  assert.throws(() => sqlStatements("CREATE TRIGGER t AFTER INSERT ON a BEGIN UPDATE b SET y = 1; END;"), /CREATE TRIGGER/);
  assert.throws(() => sqlStatements("SELECT 'open;"), /never closes/);
  assert.throws(() => sqlStatements("SELECT 1; /* open"), /never closes/);
});
