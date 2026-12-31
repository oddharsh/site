// ── Serendipity lookup_handles (mcpLookupHandles in serendipity/mcp-tools.ts) ──
// Anima's Discovery feed keys each company by its X handle and asks which
// person lists that handle on Luma. Luma stores the handle as the guest typed
// it, so these pin the matching: case, a leading @, URLs on the way in, the
// most-seen person when two share a handle, and the 50-handle cap. The SQL runs
// on real SQLite through a D1-shaped adapter, as in the frequent_people test.
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { assert, test } from "./contract-shared.ts";
import { handleSerendipity } from "../../serendipity/serendipity.ts";
import { ATTENDEE_HANDLE_INDEX_DDL, LOOKUP_HANDLES_MAX, xHandle } from "../../serendipity/mcp-tools.ts";

const MIGRATIONS = ["0001_init.sql", "0004_attendee_companies.sql"];
const migration = (name: string) => readFileSync(new URL(`../../serendipity/migrations/${name}`, import.meta.url), "utf8");

function pool() {
  const db = new DatabaseSync(":memory:");
  for (const m of MIGRATIONS) db.exec(migration(m));
  return db;
}

function d1(db: DatabaseSync, prepared: string[] = []) {
  const statement = (sql: string, params: unknown[] = []) => ({
    bind: (...p: unknown[]) => statement(sql, p),
    first: async () => db.prepare(sql).get(...(params as never[])) ?? null,
    all: async () => ({ results: db.prepare(sql).all(...(params as never[])) }),
    run: async () => db.prepare(sql).run(...(params as never[])),
  });
  return { prepare: (sql: string) => (prepared.push(sql), statement(sql)), batch: async () => [] };
}

type Person = [id: string, name: string, handle: string | null];

function seed(db: DatabaseSync, events: [id: string, start: string][], people: Person[], seen: [event: string, person: string][]) {
  const ev = db.prepare("INSERT INTO events (id, name, start_at) VALUES (?, ?, ?)");
  for (const [id, start] of events) ev.run(id, `Event ${id}`, start);
  const at = db.prepare("INSERT INTO attendees (id, name, twitter_handle) VALUES (?, ?, ?)");
  for (const [id, name, handle] of people) at.run(id, name, handle);
  const ea = db.prepare("INSERT INTO event_attendees (event_id, attendee_id) VALUES (?, ?)");
  for (const [event, person] of seen) ea.run(event, person);
}

async function call(db: DatabaseSync, handles: unknown, prepared: string[] = []) {
  const request = new Request("https://aadhar.sh/serendipity/mcp", {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "lookup_handles", arguments: { handles } } }),
  });
  const res = await handleSerendipity(request, { SERENDIPITY_DB: d1(db, prepared) }, { waitUntil() {} });
  return (await res.json()).result;
}

test("xHandle reads a handle, an @handle and a profile URL, and refuses the rest", () => {
  assert.equal(xHandle("@Acme"), "acme");
  assert.equal(xHandle(" jane_doe "), "jane_doe");
  assert.equal(xHandle("https://x.com/Acme_HQ/status/1"), "acme_hq");
  assert.equal(xHandle("twitter.com/acme?s=20"), "acme");
  assert.equal(xHandle("a".repeat(15)), "a".repeat(15));
  assert.equal(xHandle("a".repeat(16)), null);
  assert.equal(xHandle("not a handle"), null);
  assert.equal(xHandle(""), null);
});

test("lookup_handles matches without case or @, keeps request order and reports misses", async () => {
  const db = pool();
  seed(
    db,
    [
      ["past1", "2020-01-01T00:00:00Z"],
      ["past2", "2020-02-01T00:00:00Z"],
      ["soon", "2999-01-01T00:00:00Z"],
    ],
    [
      ["a1", "Ada (Acme)", "@AcmeHQ"],
      ["a2", "Acme intern", "acmehq"],
      ["j1", "Jane", "jane_doe"],
      ["n1", "No handle", null],
    ],
    [
      ["past1", "a1"],
      ["past2", "a1"],
      ["soon", "a1"],
      ["past1", "a2"],
      ["soon", "j1"],
    ],
  );
  const result = await call(db, ["jane_doe", "https://x.com/ACMEHQ", "@acmehq", "nobody", "not a handle"]);
  const body = result.structuredContent;
  assert.equal(result.content[0].text, JSON.stringify(body), "the text block is the same result, compact");
  assert.equal(body.requested, 5);
  assert.equal(body.matched, 2);
  assert.deepEqual(body.invalid, ["not a handle"]);
  assert.deepEqual(
    body.results.map((r) => [r.handle, r.person?.name ?? null, r.person?.going_to.map((e) => e.id) ?? null, r.person?.been_to.map((e) => e.id) ?? null]),
    [
      ["jane_doe", "Jane", ["soon"], []],
      ["acmehq", "Ada (Acme)", ["soon"], ["past2", "past1"]],
      ["nobody", null, null, null],
    ],
  );
  assert.equal(body.results[1].person.socials.x, "https://x.com/AcmeHQ");
});

test(`lookup_handles takes ${LOOKUP_HANDLES_MAX} handles and refuses ${LOOKUP_HANDLES_MAX + 1} or none`, async () => {
  const db = pool();
  const handles = (n: number) => Array.from({ length: n }, (_, i) => `h${i}`);
  const full = await call(db, handles(LOOKUP_HANDLES_MAX));
  assert.equal(full.isError, undefined);
  assert.equal(full.structuredContent.results.length, LOOKUP_HANDLES_MAX);
  const over = await call(db, handles(LOOKUP_HANDLES_MAX + 1));
  assert.equal(over.isError, true);
  assert.match(over.content[0].text, /handles must list 1 to 50 X handles, got 51/);
  const none = await call(db, []);
  assert.equal(none.isError, true);
  assert.match(none.content[0].text, /got 0/);
});

// Property: on seeded pools, each handle resolves to the attendee a plain JS
// scan picks (most events, then lowest id), and to nobody when none lists it.
test("lookup_handles agrees with a direct scan on seeded pools", async () => {
  for (let seedValue = 1; seedValue <= 40; seedValue++) {
    let state = seedValue;
    const rand = (n: number) => ((state = (state * 1103515245 + 12345) % 2 ** 31), Math.floor(state / 65536) % n);
    const forms = (h: string) => [h, "@" + h, h.toUpperCase(), "@" + h.toUpperCase()][rand(4)];
    const names = ["acme", "bolt", "crane", "dune"];
    const people: Person[] = Array.from({ length: 12 }, (_, i) => [`p${String(i).padStart(2, "0")}`, `Person ${i}`, rand(5) ? forms(names[rand(4)]) : null]);
    const events: [string, string][] = Array.from({ length: 6 }, (_, i) => [`e${i}`, `202${i}-01-01T00:00:00Z`]);
    const seen = new Set<string>();
    for (let k = 0; k < 30; k++) seen.add(`e${rand(6)}|${people[rand(12)][0]}`);
    const db = pool();
    seed(
      db,
      events,
      people,
      [...seen].map((s) => s.split("|") as [string, string]),
    );
    const count = (id: string) => [...seen].filter((s) => s.endsWith("|" + id)).length;
    const expected = [...names, "zed"].map((h) => {
      const owners = people.filter(([, , handle]) => handle?.replace(/^@/, "").toLowerCase() === h);
      owners.sort((a, b) => count(b[0]) - count(a[0]) || a[0].localeCompare(b[0]));
      return [h, owners[0]?.[1] ?? null];
    });
    const body = (await call(db, [...names, "zed"])).structuredContent;
    assert.deepEqual(
      body.results.map((r) => [r.handle, r.person?.name ?? null]),
      expected,
      `seed ${seedValue}`,
    );
  }
});

// Migration 0007's index turns the handle match from a scan of every attendee
// into a search. SQLite only picks it while the query's key and IS NOT NULL
// match the index word for word, so this reads the plan of the SQL the tool ran.
test("lookup_handles builds migration 0007's index on first use and searches through it", async () => {
  const handleIndex = "SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_attendees_handle'";
  const migrated = migration("0007_attendee_handle_index.sql")
    .split("\n")
    .filter((l) => l.trim() && !l.startsWith("--"))
    .join("\n")
    .trim();
  assert.equal(migrated, ATTENDEE_HANDLE_INDEX_DDL + ";");
  const db = pool();
  assert.equal(db.prepare(handleIndex).get(), undefined);
  const prepared: string[] = [];
  await call(db, ["acme"], prepared);
  assert.equal(db.prepare(handleIndex).get()?.name, "idx_attendees_handle");
  const lookup = prepared.filter((sql) => sql.includes("handle_key"));
  assert.equal(lookup.length, 1);
  const plan = db
    .prepare(`EXPLAIN QUERY PLAN ${lookup[0]}`)
    .all("acme")
    .map((row) => row.detail);
  assert.ok(plan.includes("SEARCH a USING INDEX idx_attendees_handle (<expr>=?)"), plan.join("; "));
});

// Luma stores a guest's website as the guest typed it, and both the event page
// and the MCP tools hand it on as a link. A `javascript:` one would run on this
// origin when clicked, so only http and https URLs may leave the pool.
test("a guest's website and LinkedIn URL are linked only when they are http or https", async () => {
  const db = pool();
  seed(
    db,
    [["soon", "2999-01-01T00:00:00Z"]],
    [
      ["bad", "Mallory", "mallory"],
      ["good", "Grace", "grace"],
    ],
    [
      ["soon", "bad"],
      ["soon", "good"],
    ],
  );
  const website = db.prepare("UPDATE attendees SET website = ?, linkedin_handle = ? WHERE id = ?");
  website.run("JavaScript:alert(document.domain)", "mallory-li", "bad");
  website.run("https://grace.example/?a=1&b=2", null, "good");
  const enriched = db.prepare("INSERT INTO enrichments (attendee_id, linkedin_url) VALUES (?, ?)");
  enriched.run("bad", "data:text/html,<script>alert(1)</script>");
  enriched.run("good", "https://www.linkedin.com/in/grace");

  const page = await handleSerendipity(new Request("https://aadhar.sh/serendipity/event/soon"), { SERENDIPITY_DB: d1(db) }, { waitUntil() {} });
  assert.equal(page.status, 200);
  const markup = await page.text();
  const links = [...markup.matchAll(/<a href="([^"]*)" rel="noopener external">(?:web|in)<\/a>/g)].map((m) => m[1]!);
  assert.deepEqual(new Set(links), new Set(["https://grace.example/?a=1&amp;b=2", "https://linkedin.com/in/mallory-li", "https://www.linkedin.com/in/grace"]));

  const people = (await call(db, ["mallory", "grace"])).structuredContent.results.map((r) => [r.person.socials.website, r.person.socials.linkedin]);
  assert.deepEqual(people, [
    [undefined, "https://linkedin.com/in/mallory-li"],
    ["https://grace.example/?a=1&b=2", "https://www.linkedin.com/in/grace"],
  ]);
});
