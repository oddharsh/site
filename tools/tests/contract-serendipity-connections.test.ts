// ── Serendipity connections (mcpConnections in serendipity/mcp-tools.ts) ──
// The MCP tool lists the pairs of people who share the most events. On
// 2026-12-26 it stopped joining the whole roster to itself, which grouped
// 34.6 million pairs at production's size, and started counting only the pairs
// that could rank, under fixed caps. These pin its answer, each cap at its edge
// and one past it, what it says when a cap stops it, D1's 100-parameter cap,
// and agreement with the old query on seeded pools. The SQL runs on real SQLite through a D1-shaped
// adapter.
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { assert, test } from "./contract-shared.ts";
import { handleSerendipity } from "../../serendipity/serendipity.ts";

const MIGRATIONS = ["0001_init.sql", "0004_attendee_companies.sql"];
const D1_PARAMS_MAX = 100;

type Roster = [event: string, people: string[]];
type Pair = { a: { name: string }; b: { name: string }; shared: number; shared_events: string[] };
type Answer = { min_shared: number; min_shared_requested?: number; pairs: Pair[] };

function pool(rosters: Roster[]) {
  const db = new DatabaseSync(":memory:");
  for (const m of MIGRATIONS) db.exec(readFileSync(new URL(`../../serendipity/migrations/${m}`, import.meta.url), "utf8"));
  db.exec("BEGIN");
  const event = db.prepare("INSERT INTO events (id, name, start_at) VALUES (?, ?, '2020-01-01T00:00:00Z')");
  const person = db.prepare("INSERT OR IGNORE INTO attendees (id, name) VALUES (?, ?)");
  const seen = db.prepare("INSERT INTO event_attendees (event_id, attendee_id) VALUES (?, ?)");
  for (const [id, people] of rosters) {
    event.run(id, `Event ${id}`);
    for (const name of people) {
      person.run(name, name);
      seen.run(id, name);
    }
  }
  db.exec("COMMIT");
  return db;
}

// `failAt` drops the connection on that call, counted from 1.
function d1(db: DatabaseSync, calls: string[], failAt = 0) {
  const all = (sql: string, params: unknown[]) => {
    calls.push(sql);
    if (calls.length === failAt) throw new Error("D1_ERROR: Network connection lost.");
    if (params.length > D1_PARAMS_MAX) throw new Error("D1_ERROR: too many SQL variables");
    return db.prepare(sql).all(...(params as never[]));
  };
  const statement = (sql: string, params: unknown[] = []) => ({
    bind: (...p: unknown[]) => statement(sql, p),
    first: async () => all(sql, params)[0] ?? null,
    all: async () => ({ results: all(sql, params) }),
  });
  return { prepare: (sql: string) => statement(sql), batch: async () => [] };
}

async function call(db: DatabaseSync, args: { min_shared?: number; limit?: number }, calls: string[] = [], failAt = 0) {
  const request = new Request("https://aadhar.sh/serendipity/mcp", {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "connections", arguments: args } }),
  });
  const res = await handleSerendipity(request, { SERENDIPITY_DB: d1(db, calls, failAt) }, { waitUntil() {} });
  return res.json();
}

async function connections(db: DatabaseSync, args: { min_shared?: number; limit?: number }, calls: string[] = []): Promise<Answer> {
  const body = await call(db, args, calls);
  assert.ok(body.result?.structuredContent, `connections answered ${JSON.stringify(body).slice(0, 300)}`);
  return body.result.structuredContent;
}

const flat = (answer: Answer) => answer.pairs.map((p) => [p.a.name, p.b.name, p.shared, p.shared_events.toSorted()]);

// The query the passes replaced, kept as the oracle. Its ORDER BY gains the two
// ids, because it left ties at the limit to the query plan.
function oldConnections(db: DatabaseSync, minShared: number, limit: number) {
  const rows = db
    .prepare(
      `SELECT a1.attendee_id AS id1, a2.attendee_id AS id2, COUNT(*) AS shared, GROUP_CONCAT(e.name, '|||') AS shared_names
         FROM event_attendees a1
         JOIN event_attendees a2 ON a1.event_id = a2.event_id AND a1.attendee_id < a2.attendee_id
         JOIN events e ON e.id = a1.event_id
        GROUP BY a1.attendee_id, a2.attendee_id
       HAVING shared >= ?1 ORDER BY shared DESC, id1, id2 LIMIT ?2`,
    )
    .all(minShared, limit) as { id1: string; id2: string; shared: number; shared_names: string }[];
  return rows.map((r) => [r.id1, r.id2, r.shared, r.shared_names.split("|||").toSorted()]);
}

const crowd = (n: number, prefix = "p") => Array.from({ length: n }, (_, i) => `${prefix}${String(i).padStart(4, "0")}`);

test("connections ranks pairs by shared events, then id, and names the events", async () => {
  const db = pool([
    ["e1", ["Ada", "Bea", "Cy"]],
    ["e2", ["Ada", "Bea", "Dee"]],
    ["e3", ["Ada", "Bea", "Cy"]],
    ["e4", ["Cy", "Dee"]],
  ]);
  const all = ["Event e1", "Event e2", "Event e3"];
  assert.deepEqual(flat(await connections(db, {})), [
    ["Ada", "Bea", 3, all],
    ["Ada", "Cy", 2, ["Event e1", "Event e3"]],
    ["Bea", "Cy", 2, ["Event e1", "Event e3"]],
  ]);
  assert.deepEqual(flat(await connections(db, { limit: 2 })), [
    ["Ada", "Bea", 3, all],
    ["Ada", "Cy", 2, ["Event e1", "Event e3"]],
  ]);
  assert.deepEqual(await connections(db, { min_shared: 4 }), { min_shared: 4, pairs: [] });
  assert.deepEqual(await connections(pool([]), {}), { min_shared: 2, pairs: [] });
});

test("connections at limit 100 stays under D1's bound-parameter cap", async () => {
  // 100 couples, each at 2 events of their own: 200 different people.
  const people = crowd(200);
  const rosters = Array.from({ length: 200 }, (_, i): Roster => [`e${i}`, people.slice((i >> 1) * 2, (i >> 1) * 2 + 2)]);
  const answer = await connections(pool(rosters), { limit: 100 });
  assert.equal(answer.pairs.length, 100);
  assert.equal(new Set(answer.pairs.flatMap((p) => [p.a.name, p.b.name])).size, 200);
  assert.equal(answer.min_shared_requested, undefined);
});

test("connections raises min_shared past the pairs it can't afford, and lists every pair above", async () => {
  // Two regulars at 3 events, over 1,000 people who share the same 2: 501,501
  // pairs met at each, so only pairs sharing 3 can be ranked.
  const everyone = crowd(1000);
  const uneven = pool([
    ["e1", [...everyone, "Reg", "Sam"]],
    ["e2", [...everyone, "Reg", "Sam"]],
    ["e3", ["Reg", "Sam"]],
  ]);
  const regulars = [["Reg", "Sam", 3, ["Event e1", "Event e2", "Event e3"]]];
  const calls: string[] = [];
  const raised = await connections(uneven, {}, calls);
  assert.deepEqual([raised.min_shared, raised.min_shared_requested, flat(raised)], [3, 2, regulars]);
  assert.equal(calls.length, 2);
  // The regulars alone fill a limit of 1, so the count asked for stands.
  const full = await connections(uneven, { limit: 1 });
  assert.deepEqual([full.min_shared, full.min_shared_requested, flat(full)], [2, undefined, regulars]);
});

test("connections caps the pairs met at one roster at 30,000", async () => {
  // 245 people make 29,890 pairs and 246 make 30,135.
  const under = await connections(pool([["e1", crowd(245)]]), { min_shared: 1, limit: 3 });
  assert.deepEqual(flat(under), [
    ["p0000", "p0001", 1, ["Event e1"]],
    ["p0000", "p0002", 1, ["Event e1"]],
    ["p0000", "p0003", 1, ["Event e1"]],
  ]);
  assert.equal(under.min_shared_requested, undefined);
  assert.deepEqual(await connections(pool([["e1", crowd(246)]]), { min_shared: 1, limit: 3 }), { min_shared: 2, min_shared_requested: 1, pairs: [] });
});

test("connections caps the people it reads at 1,500", async () => {
  // Couples at 2 events of their own: 750 of them, then one more person at 2.
  const people = crowd(1500);
  const couples = Array.from({ length: 1500 }, (_, i): Roster => [`e${i}`, people.slice((i >> 1) * 2, (i >> 1) * 2 + 2)]);
  const under = await connections(pool(couples), { limit: 2 });
  assert.deepEqual(
    [under.min_shared_requested, flat(under)],
    [
      undefined,
      [
        ["p0000", "p0001", 2, ["Event e0", "Event e1"]],
        ["p0002", "p0003", 2, ["Event e2", "Event e3"]],
      ],
    ],
  );
  const over = pool([...couples, ["s1", ["solo"]], ["s2", ["solo"]]]);
  assert.deepEqual(await connections(over, { limit: 2 }), { min_shared: 3, min_shared_requested: 2, pairs: [] });
});

test("connections ranks a tie wider than the 1,000 pairs it checks", async () => {
  // 60 people at the same 2 events are 1,770 pairs, all sharing 2.
  const db = pool([
    ["e1", crowd(60)],
    ["e2", crowd(60)],
  ]);
  const answer = await connections(db, { limit: 100 });
  assert.equal(answer.min_shared_requested, undefined);
  assert.deepEqual(flat(answer), oldConnections(db, 2, 100));
});

test("a dropped D1 connection is an error on either call, never a short answer", async () => {
  const db = pool([
    ["e1", ["Ada", "Bea"]],
    ["e2", ["Ada", "Bea"]],
  ]);
  for (const failAt of [1, 2]) {
    assert.deepEqual(await call(db, {}, [], failAt), {
      jsonrpc: "2.0",
      id: 1,
      error: { code: -32603, message: "Internal error: D1_ERROR: Network connection lost." },
    });
  }
  assert.equal((await call(db, {}, [], 3)).result.structuredContent.pairs.length, 1);
});

test("connections agrees with the query it replaced on seeded pools", async () => {
  let s = 20261226;
  const rand = (n: number) => ((s = (s * 1103515245 + 12345) % 2147483648), (s >> 8) % n);
  for (let round = 0; round < 40; round++) {
    const people = crowd(2 + rand(40));
    // Squaring the draw makes a few people regulars, as in the real pool.
    const rosters = Array.from({ length: 1 + rand(20) }, (_, i): Roster => {
      const names = Array.from({ length: rand(people.length) }, () => people[Math.floor((rand(1000) / 1000) ** 2 * people.length)]);
      return [`e${i}`, [...new Set(names)]];
    });
    const db = pool(rosters);
    const minShared = 1 + rand(4);
    const limit = 1 + rand(40);
    const answer = await connections(db, { min_shared: minShared, limit });
    assert.equal(answer.min_shared_requested, undefined);
    assert.deepEqual(flat(answer), oldConnections(db, minShared, limit), `round ${round}, min_shared ${minShared}, limit ${limit}`);
  }
});
