// worst-case.ts: the rows browser:check seeds before a local sweep, so a page
// drawn from data is read with the widest text it can be handed.
//
// The local harness starts with empty D1, and an empty table never overflows
// (gotcha 97: /around and /ledger passed locally and scrolled in production).
// These rows are what a stranger can put on a page: a Luma event and its guest
// list arrive through Serendipity's sync, and a guestbook entry and its user
// agent come straight from the signer. Each string is aimed at one way a line
// fails to wrap; WORST says which.
//
// Serendipity has no public write route, so its rows go into D1 directly,
// after its own migrations. The guestbook does, so its entries are signed
// through POST /guestbook, and the page shows what the sanitizer let through.
import { readdirSync, readFileSync } from "node:fs";
import { unstable_splitSqlQuery } from "wrangler";
import type { TestHarness } from "wrangler";
import { LIMITS } from "../../src/worker/guestbook.ts";

const root = new URL("../../", import.meta.url);

/** One string per failure, sized to the cap its field has, if any. */
export const WORST = {
  /** No break opportunity at all: a `nowrap` parent or a flex item without min-width: 0 holds it open. */
  unbroken: "Supercalifragilisticexpialidocious".repeat(4),
  /** A URL-shaped token, which a browser breaks only at its few punctuation marks. */
  handle: "first.middle.lastname+events-and-meetups@subdomain.example-company-name.co.uk",
  /** Fullwidth Latin: each glyph is about twice an ASCII glyph, and there is no space to break at. */
  fullwidth: "ＷＩＤＥＳＴ　ＰＯＳＳＩＢＬＥ　ＮＡＭＥ".repeat(2),
  /** Right-to-left text beside left-to-right, with emoji ZWJ sequences that are one glyph of several code units. */
  mixed: "مؤتمر الذكاء الاصطناعي 👩🏽‍💻👨‍👩‍👧‍👦 東京 नमस्ते",
  /** The shortest name a field accepts. */
  short: "Q",
} as const;

/** Upcoming and past both render, in separate groups, so one of each. */
const DAY_MS = 86_400_000;

/** The two D1 calls the seed makes. The tools program has no Workers types (D1Database). */
type Statement = { bind(...values: unknown[]): Statement };
type D1 = { prepare(sql: string): Statement; batch(statements: Statement[]): Promise<unknown> };

/**
 * Seeds Serendipity's D1 with three events and their guests, and returns the
 * event pages to sweep beside the manifest's /serendipity.
 */
async function seedSerendipity(server: TestHarness): Promise<string[]> {
  const env = await server.getWorker<{ SERENDIPITY_DB: D1 }>().getEnv();
  const db = env.SERENDIPITY_DB;
  const dir = new URL("serendipity/migrations/", root);
  for (const file of readdirSync(dir).sort()) {
    const statements = unstable_splitSqlQuery(readFileSync(new URL(file, dir), "utf8"));
    await db.batch(statements.map((sql) => db.prepare(sql)));
  }
  const soon = new Date(Date.now() + 7 * DAY_MS).toISOString();
  const gone = new Date(Date.now() - 7 * DAY_MS).toISOString();
  const events = [
    { id: "worst-unbroken", name: WORST.unbroken, location: WORST.handle, start_at: soon, description: WORST.unbroken.repeat(3) },
    { id: "worst-mixed", name: `${WORST.mixed} ${WORST.fullwidth}`, location: WORST.fullwidth, start_at: soon, description: WORST.mixed },
    { id: "worst-short", name: WORST.short, location: WORST.short, start_at: gone, description: WORST.short },
  ];
  const people = [
    { id: "worst-a1", name: WORST.unbroken, bio: WORST.handle, company: WORST.unbroken, role: WORST.fullwidth, twitter: WORST.unbroken },
    { id: "worst-a2", name: WORST.mixed, bio: WORST.mixed, company: WORST.mixed, role: WORST.mixed, twitter: null },
    { id: "worst-a3", name: WORST.short, bio: null, company: null, role: null, twitter: WORST.short },
  ];
  const labels = [WORST.unbroken, WORST.mixed, WORST.short];
  const writes = [
    ...events.map((e) =>
      db
        .prepare("INSERT INTO events (id, name, description, start_at, location, url, user_status) VALUES (?, ?, ?, ?, ?, ?, 'going')")
        .bind(e.id, e.name, e.description, e.start_at, e.location, `https://lu.ma/${e.id}`),
    ),
    ...people.map((p) =>
      db
        .prepare("INSERT INTO attendees (id, name, bio_short, website, twitter_handle) VALUES (?, ?, ?, ?, ?)")
        .bind(p.id, p.name, p.bio, WORST.handle, p.twitter),
    ),
    ...people.map((p) => db.prepare("INSERT INTO enrichments (attendee_id, company, role, location) VALUES (?, ?, ?, ?)").bind(p.id, p.company, p.role, p.bio)),
    ...labels.map((label, i) => db.prepare("INSERT INTO user_cookies (user_key, cookies_json, label) VALUES (?, '[]', ?)").bind(`worst-${i}`, label)),
    // Every guest at every event, the first one hosting it, and every contributor on every event.
    ...events.flatMap((e) =>
      people.map((p, i) => db.prepare("INSERT INTO event_attendees (event_id, attendee_id, is_host) VALUES (?, ?, ?)").bind(e.id, p.id, i === 0 ? 1 : 0)),
    ),
    ...events.flatMap((e) => labels.map((_, i) => db.prepare("INSERT INTO event_contributions (event_id, user_key) VALUES (?, ?)").bind(e.id, `worst-${i}`))),
  ];
  await db.batch(writes);
  return events.map((e) => `/serendipity/event/${e.id}`);
}

/**
 * Three signatures, the most GUESTBOOK_RL lets one address make in a minute.
 * A header is a ByteString, so no user agent carries the mixed-script string.
 */
async function signGuestbook(server: TestHarness) {
  const fill = (s: string, max: number) => s.repeat(Math.ceil(max / s.length)).slice(0, max);
  const signers = [
    {
      ua: fill(WORST.unbroken, 400),
      body: {
        name: fill(WORST.unbroken, LIMITS.name),
        purpose: fill(WORST.handle, LIMITS.purpose),
        tools: Array.from({ length: LIMITS.tools }, (_, i) => fill(`${i}${WORST.unbroken}`, LIMITS.tool)),
        note: fill(WORST.unbroken, LIMITS.note),
      },
    },
    {
      ua: WORST.handle,
      body: { name: fill(WORST.mixed, LIMITS.name), purpose: fill(WORST.fullwidth, LIMITS.purpose), tools: [WORST.mixed], note: WORST.mixed },
    },
    { ua: WORST.short, body: { name: WORST.short, purpose: WORST.short } },
  ];
  for (const { ua, body } of signers) {
    const response = await server.fetch("/guestbook", {
      method: "POST",
      headers: { "content-type": "application/json", "user-agent": ua, "cf-connecting-ip": "198.51.100.7" },
      body: JSON.stringify(body),
    });
    if (response.status !== 201) throw new Error(`worst-case: /guestbook refused a signature with ${response.status}: ${await response.text()}`);
  }
}

/** Seeds every store the sweep reads, and returns the pages it adds to the sweep. */
export async function seedWorstCase(server: TestHarness): Promise<string[]> {
  await signGuestbook(server);
  return seedSerendipity(server);
}
