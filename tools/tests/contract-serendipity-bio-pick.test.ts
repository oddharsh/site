// ── Serendipity bio pass pick (askOwedBios in serendipity/serendipity.ts) ──
// Which bios a pass asks about, and in what order: never-asked people at an
// upcoming event, then every other never-asked bio, then the oldest answers
// whose request hash moved. On 2026-12-11 the pick was rewritten from one
// sorted join of the whole pool (42,255 D1 rows a call) into three branches
// that each read their own index. These run classifyRoles on real SQLite with
// the migrations applied, record the order Clef is asked in, and hold it to the
// old query on seeded pools.
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { assert, test } from "./contract-shared.ts";
import { ATTENDEE_ROLES_DDL, ATTENDEE_ROLES_STAMP_DDL, buildRoleRequest } from "../../serendipity/roles.ts";
import { ATTENDEE_COMPANIES_STAMP_DDL } from "../../serendipity/companies.ts";
import { tagInputHash } from "../../serendipity/event-tags.ts";
import { ATTENDEE_BIO_INDEX_DDL, classifyRoles } from "../../serendipity/serendipity.ts";

const migration = (name: string) => readFileSync(new URL(`../../serendipity/migrations/${name}`, import.meta.url), "utf8");
const statements = (sql: string) =>
  sql
    .split("\n")
    .filter((l) => l.trim() && !l.startsWith("--"))
    .join("\n")
    .split(/;\s*\n?/)
    .map((s) => s.trim())
    .filter(Boolean);

function pool() {
  const db = new DatabaseSync(":memory:");
  db.exec(migration("0001_init.sql"));
  return db;
}

// The shim serendipity.ts builds over D1 (db()), over node:sqlite instead.
function shim(db: DatabaseSync) {
  return {
    raw: {
      prepare: (sql: string) => sql,
      async batch(sqls: string[]) {
        for (const sql of sqls) db.exec(sql);
      },
    },
    stmt: (sql: string, ...args: unknown[]) => ({ sql, args }),
    async batch(stmts: { sql: string; args: unknown[] }[]) {
      for (const s of stmts) db.prepare(s.sql).run(...(s.args as never[]));
    },
    prepare: (sql: string) => ({ all: async (...args: unknown[]) => db.prepare(sql).all(...(args as never[])) }),
  };
}

const answer = { answers: { role: { type: "choice", choice: "operator", confidence: 0.5, probabilities: { operator: 0.5 } } } };

async function askedBios(db: DatabaseSync, limit: number) {
  const asked: string[] = [];
  const AI = {
    async run(_model, input) {
      asked.push(input.state.bio);
      return answer;
    },
  };
  const r = await classifyRoles(shim(db), { AI }, limit);
  return { asked, r };
}

const hashOf = (bio: string) => tagInputHash(buildRoleRequest(bio));

type Person = { id: string; bio: string | null; answered?: { at: string; fresh: boolean } };

async function seed(db: DatabaseSync, events: [id: string, start: string | null][], people: Person[], seen: [event: string, person: string][]) {
  db.exec(ATTENDEE_ROLES_DDL);
  for (const [id, start] of events) db.prepare("INSERT INTO events (id, name, start_at) VALUES (?, ?, ?)").run(id, id, start);
  for (const p of people) {
    db.prepare("INSERT INTO attendees (id, name, bio_short) VALUES (?, ?, ?)").run(p.id, p.id, p.bio);
    if (p.answered)
      db.prepare("INSERT INTO attendee_roles (attendee_id, role, confidence, model, input_hash, classified_at) VALUES (?, 'operator', 0.5, 'clef', ?, ?)").run(
        p.id,
        p.answered.fresh ? await hashOf(p.bio!) : "stale",
        p.answered.at,
      );
  }
  for (const [event, person] of seen) db.prepare("INSERT INTO event_attendees (event_id, attendee_id) VALUES (?, ?)").run(event, person);
}

test("the runtime index DDL is migration 0006's statements, each on one line", () => {
  assert.deepEqual(statements(migration("0006_bio_pass_indexes.sql")), [ATTENDEE_BIO_INDEX_DDL, ATTENDEE_COMPANIES_STAMP_DDL, ATTENDEE_ROLES_STAMP_DDL]);
  for (const ddl of [ATTENDEE_BIO_INDEX_DDL, ATTENDEE_COMPANIES_STAMP_DDL, ATTENDEE_ROLES_STAMP_DDL]) assert.ok(!ddl.includes("\n"));
});

test("a pass asks upcoming never-asked bios, then the rest, then the oldest stale answers", async () => {
  const db = pool();
  await seed(
    db,
    [
      ["future", "2999-01-01T00:00:00.000Z"],
      ["past", "2020-01-01T00:00:00.000Z"],
    ],
    [
      { id: "stale-new", bio: "stale, answered later", answered: { at: "2026-12-01 00:00:00", fresh: false } },
      { id: "fresh", bio: "fresh answer", answered: { at: "2026-01-01 00:00:00", fresh: true } },
      { id: "never-past", bio: "never asked, past event" },
      { id: "stale-old", bio: "stale, answered first", answered: { at: "2026-06-01 00:00:00", fresh: false } },
      { id: "never-future", bio: "never asked, upcoming event" },
      { id: "blank", bio: "   " },
      { id: "none", bio: null },
    ],
    [
      ["past", "never-past"],
      ["future", "never-future"],
      ["past", "never-future"],
      ["future", "blank"],
    ],
  );
  const { asked, r } = await askedBios(db, 10);
  assert.deepEqual(asked, ["never asked, upcoming event", "never asked, past event", "stale, answered first", "stale, answered later"]);
  assert.deepEqual(r, { scanned: 5, asked: 4, classified: 4, stated: 4, failed: {}, remaining: 0 });
  // Answered, the same pool owes nothing until a hash moves.
  assert.deepEqual((await askedBios(db, 10)).asked, []);
});

test("the limit cuts the pick in its order, and a past event earns no place", async () => {
  const db = pool();
  // The past events and their guests come first in every table and index
  // (events are walked by id), so a pick that read any of them as upcoming
  // would ask that guest first. The one an hour ago is inside the pick's
  // one-day index bound, so only its exact time test keeps it out.
  await seed(
    db,
    [
      ["a-past", "2020-01-01T00:00:00.000Z"],
      ["a-started", new Date(Date.now() - 3_600_000).toISOString()],
      ["b-future", "2999-01-01T00:00:00.000Z"],
    ],
    [
      { id: "a", bio: "went to a past event" },
      { id: "s", bio: "went to one an hour ago" },
      { id: "b", bio: "upcoming" },
    ],
    [
      ["a-past", "a"],
      ["a-started", "s"],
      ["b-future", "b"],
    ],
  );
  assert.deepEqual((await askedBios(db, 1)).asked, ["upcoming"]);
  assert.deepEqual((await askedBios(db, 2)).asked.sort(), ["went to a past event", "went to one an hour ago"]);
  assert.deepEqual((await askedBios(db, 1)).asked, []);
});

// The query the rewrite replaced, as the oracle: the bios it owes, in order.
async function oldOwed(db: DatabaseSync) {
  const rows = db
    .prepare(
      `SELECT a.id, a.bio_short, c.input_hash,
              (c.attendee_id IS NULL) AS never,
              (c.attendee_id IS NULL AND EXISTS (SELECT 1 FROM event_attendees ea JOIN events e ON e.id = ea.event_id
                        WHERE ea.attendee_id = a.id AND datetime(e.start_at) >= datetime('now'))) AS upcoming
       FROM attendees a LEFT JOIN attendee_roles c ON c.attendee_id = a.id
      WHERE a.bio_short IS NOT NULL AND trim(a.bio_short) <> ''
      ORDER BY (c.attendee_id IS NULL) DESC, upcoming DESC, c.classified_at ASC LIMIT 300`,
    )
    .all() as { bio_short: string; input_hash: string | null; never: number; upcoming: number }[];
  const owed: [group: number, bio: string][] = [];
  for (const r of rows) if ((await hashOf(r.bio_short)) !== r.input_hash) owed.push([r.upcoming ? 0 : r.never ? 1 : 2, r.bio_short]);
  return owed;
}

test("a pass asks what the old query owed, group by group, on seeded pools", async () => {
  let s = 20261211;
  const rand = (n: number) => ((s = (s * 1103515245 + 12345) % 2147483648), s % n);
  for (let round = 0; round < 40; round++) {
    const db = pool();
    const events = Array.from(
      { length: 1 + rand(6) },
      (_, i) => [`e${i}`, rand(2) ? "2020-06-01T00:00:00.000Z" : "2999-06-01T00:00:00.000Z"] as [string, string],
    );
    const people: Person[] = Array.from({ length: rand(40) }, (_, i) => {
      const bio = rand(6) === 0 ? null : rand(8) === 0 ? " " : `bio ${i}`;
      // Distinct stamps, so the oldest-first group has one right order.
      const answered = bio && rand(2) ? { at: `2026-01-01 00:00:${String(i).padStart(2, "0")}`, fresh: rand(2) === 0 } : undefined;
      return { id: `p${i}`, bio, answered };
    });
    const seen = new Map<string, [string, string]>();
    for (let k = rand(60); k > 0 && people.length; k--) {
      const pair: [string, string] = [events[rand(events.length)][0], people[rand(people.length)].id];
      seen.set(pair.join("|"), pair);
    }
    await seed(db, events, people, [...seen.values()]);
    const want = await oldOwed(db);
    const { asked } = await askedBios(db, 1000);
    const group = new Map(want.map(([g, bio]) => [bio, g]));
    assert.deepEqual(
      asked.map((bio) => group.get(bio)),
      want.map(([g]) => g),
      `round ${round}: groups in order`,
    );
    for (const g of [0, 1])
      assert.deepEqual(
        asked.filter((bio) => group.get(bio) === g).sort(),
        want
          .filter(([wg]) => wg === g)
          .map(([, bio]) => bio)
          .sort(),
        `round ${round}: group ${g}`,
      );
    assert.deepEqual(
      asked.filter((bio) => group.get(bio) === 2),
      want.filter(([g]) => g === 2).map(([, bio]) => bio),
      `round ${round}: oldest answers first`,
    );
  }
});
