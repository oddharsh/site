// ── the census GETs read, and never create ───────────────────────────────────
// Both census reads used to await two CREATE TABLE statements first, and
// census.json then ran its two SELECTs in sequence: 4 D1 round trips where one
// latency window does (medians 87 to 106 ms each, production, 6.5 days to
// 2026-12-26). Now cronCensus alone creates, a missing table reads as no rows,
// and the two SELECTs start together. The SQL runs against real SQLite, so the
// missing-table text comes from SQLite, wrapped the way the D1 binding wraps it.
import { DatabaseSync } from "node:sqlite";
import { setImmediate as tick } from "node:timers/promises";
import { CENSUS_ROSTER, cronCensus, handleCensusJson, handleCensusTable } from "../census.ts";
import { assert, test } from "../../../tools/tests/contract-shared.ts";

const SERIES = "SELECT ts, ymd, host, url, tier, score, level, doors, verdict, surfaces FROM lens_census ORDER BY host, ts";
const SWEEP = "SELECT ymd, host, ts, stage, outcome, detail FROM lens_census_runs WHERE ymd = (SELECT MAX(ymd) FROM lens_census_runs)";
const EMPTY = { ok: true, roster: 16, snapshots: 0, firstYmd: null, lastYmd: null, lastSweep: null, sites: [] };
const EXAMPLE = {
  host: "example.com",
  url: "https://example.com/",
  tier: "open",
  score: 40,
  level: 1,
  doors: 2,
  verdict: "v",
  delta: 0,
  surfaces: {},
  series: [{ ymd: "2026-12-20", score: 40, tier: "open", doors: 2 }],
};

/** `before(sql)` runs once a statement has started and may reject or hold it. */
function d1({ before = async (_sql: string) => {} } = {}) {
  const raw = new DatabaseSync(":memory:");
  const statements: string[] = [];
  const send = async (sql: string, run: () => unknown) => {
    statements.push(sql);
    await before(sql);
    try {
      return run();
    } catch (e) {
      throw new Error(`D1_ERROR: ${(e as Error).message}: SQLITE_ERROR`, { cause: e });
    }
  };
  return {
    raw,
    statements,
    exec: (sql: string) => send(sql, () => raw.exec(sql)),
    prepare: (sql: string) => ({ bind: () => ({ sql }), all: () => send(sql, () => ({ results: raw.prepare(sql).all() })) }),
    batch: async () => [],
  };
}

const sweep = (db) => cronCensus({ RESTORE_DB: db, CENSUS_WORKFLOW: { create: async ({ id }) => ({ id }) } });

/** A database the cron has made, holding one snapshot of one host. */
async function seeded(options = {}) {
  const db = d1(options);
  await sweep(db);
  db.raw.exec("INSERT INTO lens_census VALUES (1, '2026-12-20', 'example.com', 'https://example.com/', 'open', 40, 1, 2, 'v', '{}')");
  db.statements.length = 0;
  return db;
}

const json = (db) => handleCensusJson(new Request("https://aadhar.sh/lens/census.json"), { RESTORE_DB: db });

test("census.json on a database with no tables answers the empty census and creates nothing", async () => {
  const db = d1();
  const r = await json(db);
  assert.equal(r.status, 200);
  assert.deepEqual(await r.json(), EMPTY);
  assert.deepEqual(db.statements, [SERIES, SWEEP]);
  assert.deepEqual(db.raw.prepare("SELECT name FROM sqlite_master").all(), []);
});

test("table.html on a database with no tables draws the empty roster in one read", async () => {
  const db = d1();
  const r = await handleCensusTable(new Request("https://aadhar.sh/lens/census/table.html"), { RESTORE_DB: db });
  assert.equal(r.status, 200);
  assert.match(await r.text(), /No snapshots recorded yet\./);
  assert.deepEqual(db.statements, [SERIES]);
});

test("a missing lens_census_runs costs lastSweep and never the series", async () => {
  const db = await seeded();
  db.raw.exec("DROP TABLE lens_census_runs");
  const r = await json(db);
  assert.equal(r.status, 200);
  assert.deepEqual(await r.json(), { ...EMPTY, snapshots: 1, firstYmd: "2026-12-20", lastYmd: "2026-12-20", sites: [EXAMPLE] });
});

test("census.json starts both reads before either resolves", async () => {
  const gate = Promise.withResolvers<void>();
  const db = d1({ before: () => gate.promise });
  const pending = json(db);
  // Several macrotasks, so a second read queued behind the first would show as
  // missing rather than as merely late.
  for (let i = 0; i < 3; i++) await tick();
  const started = [...db.statements];
  gate.resolve();
  assert.equal((await pending).status, 200);
  assert.deepEqual(started, [SERIES, SWEEP]);
});

test("a failed lastSweep read still serves the series", async () => {
  const db = await seeded({
    before: async (sql) => {
      if (sql === SWEEP) throw new Error("D1_ERROR: Network connection lost.");
    },
  });
  const r = await json(db);
  assert.equal(r.status, 200);
  assert.deepEqual(await r.json(), {
    ...EMPTY,
    snapshots: 1,
    firstYmd: "2026-12-20",
    lastYmd: "2026-12-20",
    lastSweep: { error: "D1_ERROR: Network connection lost." },
    sites: [EXAMPLE],
  });
});

// The second case names lens_census_runs in the series read's own failure: it
// has lens_census as a prefix, and a loose match would call the census empty.
for (const message of ["D1_ERROR: Network connection lost.", "D1_ERROR: no such table: lens_census_runs: SQLITE_ERROR"]) {
  test(`a series read failing with "${message}" is a 503, with no rejection left behind`, async () => {
    const unhandled: unknown[] = [];
    const answered = Promise.withResolvers<void>();
    const onUnhandled = (e: unknown) => unhandled.push(e);
    const original = console.error;
    process.on("unhandledRejection", onUnhandled);
    console.error = () => {};
    try {
      const db = d1({
        before: async (sql) => {
          if (sql === SERIES) throw new Error(message);
          await answered.promise;
          throw new Error("D1_ERROR: late");
        },
      });
      const r = await json(db);
      assert.equal(r.status, 503);
      assert.equal(r.headers.get("retry-after"), "60");
      assert.deepEqual(await r.json(), { ok: false, error: "census storage read failed", code: "storage_unavailable" });
      // The other read fails only now, after the 503 has gone out.
      answered.resolve();
      for (let i = 0; i < 3; i++) await tick();
      assert.deepEqual(unhandled, []);
    } finally {
      console.error = original;
      process.off("unhandledRejection", onUnhandled);
    }
  });
}

test("cronCensus still creates both tables", async () => {
  const db = d1();
  assert.equal((await sweep(db)).created, CENSUS_ROSTER.length);
  const tables = db.raw.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all();
  assert.deepEqual(
    tables.map((t) => t.name),
    ["lens_census", "lens_census_runs"],
  );
});
