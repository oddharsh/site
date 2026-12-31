// ── Serendipity frequent_people (mcpFrequentPeople in serendipity/serendipity.ts) ──
// The MCP tool ranks people by how many events they turned up at. On 2026-12-11
// it was rewritten to count event_attendees first and name only the top of the
// count, because grouping the whole join read 253,515 D1 rows a call against a
// 5,000,000 a day free cap. These pin its answer: literal results on a small
// pool, a tie wider than the count window, and agreement with the old query on
// seeded pools. The SQL runs on real SQLite through a D1-shaped adapter.
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { assert, test } from "./contract-shared.ts";
import { handleSerendipity } from "../../serendipity/serendipity.ts";

const MIGRATIONS = ["0001_init.sql", "0004_attendee_companies.sql"];

function pool() {
  const db = new DatabaseSync(":memory:");
  for (const m of MIGRATIONS) db.exec(readFileSync(new URL(`../../serendipity/migrations/${m}`, import.meta.url), "utf8"));
  return db;
}

function d1(db: DatabaseSync) {
  const statement = (sql: string, params: unknown[] = []) => ({
    bind: (...p: unknown[]) => statement(sql, p),
    first: async () => db.prepare(sql).get(...(params as never[])) ?? null,
    all: async () => ({ results: db.prepare(sql).all(...(params as never[])) }),
    run: async () => db.prepare(sql).run(...(params as never[])),
  });
  return { prepare: (sql: string) => statement(sql), batch: async () => [] };
}

function seed(db: DatabaseSync, events: [id: string, start: string | null][], people: string[], seen: [event: string, person: string][]) {
  const ev = db.prepare("INSERT INTO events (id, name, start_at) VALUES (?, ?, ?)");
  for (const [id, start] of events) ev.run(id, `Event ${id}`, start);
  const at = db.prepare("INSERT INTO attendees (id, name) VALUES (?, ?)");
  for (const name of people) at.run(`id-${name}`, name);
  const ea = db.prepare("INSERT INTO event_attendees (event_id, attendee_id) VALUES (?, ?)");
  for (const [event, person] of seen) ea.run(event, `id-${person}`);
}

async function frequentPeople(db: DatabaseSync, args: { when?: string; limit?: number }) {
  const request = new Request("https://aadhar.sh/serendipity/mcp", {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "frequent_people", arguments: args } }),
  });
  const res = await handleSerendipity(request, { SERENDIPITY_DB: d1(db) }, { waitUntil() {} });
  const body = await res.json();
  assert.ok(body.result?.structuredContent, `frequent_people answered ${JSON.stringify(body).slice(0, 300)}`);
  return body.result.structuredContent.people.map((p) => [p.name, p.events, p.times_seen]);
}

// The query the rewrite replaced, kept as the oracle. Its ORDER BY gains the
// a.id tiebreak so two people with one name compare deterministically.
function oldFrequentPeople(db: DatabaseSync, when: string, limit: number, now: string) {
  const filter = when === "upcoming" ? "AND (e.start_at IS NULL OR e.start_at >= ?)" : when === "past" ? "AND (e.start_at IS NOT NULL AND e.start_at < ?)" : "";
  const rows = db
    .prepare(
      `SELECT a.name, COUNT(DISTINCT ea.event_id) AS events,
              (SELECT COUNT(*) FROM event_attendees seen WHERE seen.attendee_id = a.id) AS times_seen
         FROM attendees a JOIN event_attendees ea ON ea.attendee_id = a.id JOIN events e ON e.id = ea.event_id
        WHERE 1=1 ${filter}
        GROUP BY a.id ORDER BY events DESC, a.name ASC, a.id ASC LIMIT ?`,
    )
    .all(...((filter ? [now, limit] : [limit]) as never[])) as { name: string; events: number; times_seen: number }[];
  return rows.map((r) => [r.name, r.events, r.times_seen]);
}

test("frequent_people ranks by events, then name, and slices by when", async () => {
  const db = pool();
  seed(
    db,
    [
      ["p1", "2020-01-01T00:00:00Z"],
      ["p2", "2020-02-01T00:00:00Z"],
      ["u1", "2999-01-01T00:00:00Z"],
      ["tba", null],
    ],
    ["Ada", "Bea", "Cy", "Dee"],
    [
      ["p1", "Cy"],
      ["p2", "Cy"],
      ["u1", "Cy"],
      ["p1", "Bea"],
      ["u1", "Bea"],
      ["p1", "Ada"],
      ["tba", "Ada"],
      ["tba", "Dee"],
    ],
  );
  assert.deepEqual(await frequentPeople(db, { limit: 3 }), [
    ["Cy", 3, 3],
    ["Ada", 2, 2],
    ["Bea", 2, 2],
  ]);
  // upcoming counts undated events too, so Ada's tba event ties her with Bea and Cy.
  assert.deepEqual(await frequentPeople(db, { when: "upcoming", limit: 10 }), [
    ["Ada", 1, 2],
    ["Bea", 1, 2],
    ["Cy", 1, 3],
    ["Dee", 1, 1],
  ]);
  assert.deepEqual(await frequentPeople(db, { when: "past", limit: 1 }), [["Cy", 2, 3]]);
  // the limit keeps its edge: 4 people at limit 4 and at limit 5.
  assert.equal((await frequentPeople(db, { limit: 4 })).length, 4);
  assert.equal((await frequentPeople(db, { limit: 5 })).length, 4);
});

test("a tie wider than the count window still returns the names that sort first", async () => {
  const db = pool();
  // 150 people at one event each. The count groups by attendee id, so ids that
  // sort opposite to names put the alphabetically first names past a 100-row
  // count window.
  seed(db, [["e", "2020-01-01T00:00:00Z"]], [], []);
  for (let i = 0; i < 150; i++) {
    db.prepare("INSERT INTO attendees (id, name) VALUES (?, ?)").run(`id-${String(i).padStart(3, "0")}`, `P${String(149 - i).padStart(3, "0")}`);
    db.prepare("INSERT INTO event_attendees (event_id, attendee_id) VALUES ('e', ?)").run(`id-${String(i).padStart(3, "0")}`);
  }
  assert.deepEqual(await frequentPeople(db, { limit: 3 }), [
    ["P000", 1, 1],
    ["P001", 1, 1],
    ["P002", 1, 1],
  ]);
});

test("frequent_people agrees with the query it replaced on seeded pools", async () => {
  let s = 20261211;
  const rand = (n: number) => ((s = (s * 1103515245 + 12345) % 2147483648), s % n);
  const now = new Date().toISOString();
  for (let round = 0; round < 30; round++) {
    const db = pool();
    const events = Array.from(
      { length: 1 + rand(12) },
      (_, i) => [`e${i}`, rand(5) === 0 ? null : rand(2) ? "2020-06-01T00:00:00Z" : "2999-06-01T00:00:00Z"] as [string, string | null],
    );
    // Few distinct names, so name ties between different people happen.
    const people = Array.from({ length: 1 + rand(40) }, (_, i) => `N${rand(15)}-${i}`);
    const seen = new Map<string, [string, string]>();
    for (let k = rand(120); k > 0; k--) {
      const pair: [string, string] = [events[rand(events.length)][0], people[rand(people.length)]];
      seen.set(pair.join("|"), pair);
    }
    seed(db, events, people, [...seen.values()]);
    for (const when of ["all", "upcoming", "past"]) {
      const limit = 1 + rand(20);
      assert.deepEqual(await frequentPeople(db, { when, limit }), oldFrequentPeople(db, when, limit, now), `round ${round}, when ${when}, limit ${limit}`);
    }
  }
});

test("dashboard cards stop at the cap, and carry empty rosters and distinct contributor labels", async () => {
  const { dashboardUpcoming, dashboardPast, db } = await import("../../serendipity/queries.ts");
  const database = pool();
  try {
    seed(
      database,
      [
        ["empty", null],
        ["shown", "2026-01-01"],
        ["hidden", "2025-01-01"],
      ],
      ["A"],
      [["shown", "A"]],
    );
    database.exec(`INSERT INTO user_cookies(user_key, cookies_json, label) VALUES ('u','{}','A, B'), ('v','{}','A, B');
      INSERT INTO event_contributions(event_id,user_key) VALUES ('empty','u'), ('empty','v'), ('hidden','u')`);
    const d = db({ SERENDIPITY_DB: d1(database) });
    const card = (e) => [e.id, e.contributors, e.attendee_count];
    assert.deepEqual((await dashboardUpcoming(d)).map(card), [["empty", "A, B", null]]);
    assert.deepEqual((await dashboardPast(d, 1)).map(card), [["shown", null, 1]]);
    assert.deepEqual((await dashboardPast(d, 2)).map(card), [
      ["shown", null, 1],
      ["hidden", "A, B", null],
    ]);
  } finally {
    database.close();
  }
});

test("the clock decides which events are upcoming, whatever format their dates came in", async () => {
  const { dashboardUpcoming, dashboardCounts, dashboardPast, db } = await import("../../serendipity/queries.ts");
  const hour = 3_600_000;
  const zoneless = (t: number) => new Date(t).toISOString().slice(0, 19).replace("T", " ");
  // The same instant as a clock 12 hours behind UTC writes it, so its date can be yesterday's.
  const behind = (t: number) => `${new Date(t - 12 * hour).toISOString().slice(0, 19)}-12:00`;
  const database = pool();
  const now = Date.now();
  seed(
    database,
    [
      ["zoneless-soon", zoneless(now + hour)],
      ["behind-soon", behind(now + hour)],
      ["zoneless-past", zoneless(now - hour)],
      ["behind-past", behind(now - hour)],
      ["unreadable", "soon"],
      ["undated", null],
    ],
    [],
    [],
  );
  const d = db({ SERENDIPITY_DB: d1(database) });
  const ids = (events: { id: string }[]) => events.map((e) => e.id).sort();
  assert.deepEqual(ids(await dashboardUpcoming(d)), ["behind-soon", "undated", "zoneless-soon"]);
  assert.deepEqual(ids(await dashboardPast(d, 30)), ["behind-past", "zoneless-past"]);
  assert.deepEqual({ ...(await dashboardCounts(d)) }, { events: 6, past: 2 });
  database.close();
});
