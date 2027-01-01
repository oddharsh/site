// ── fresh:check judges each feed by the date it publishes (lib/feed-age.ts) ──
// The bodies come from the real handlers over a store written N days ago with
// every source down, which is what a dead source looks like in production: a
// 200 and old data. A handler that renames its date fails the young case here
// instead of filing an issue every night.
import { assert, test } from "../../../tools/tests/contract-shared.ts";
import { FEEDS, judgeFeed } from "../../../tools/lib/feed-age.ts";
import { routeFetch } from "../../../tools/lib/fetch-routes.ts";
import { handleAroundJson, NEIGHBORS } from "../around.ts";
import { handleCensusJson } from "../census.ts";
import { handleCoffeeAvailability } from "../coffee.ts";
import { handleDynoJson } from "../dyno.ts";
import { handleGithubJson } from "../github.ts";
import { handleReadingList } from "../reading.ts";
import { handleRnTracks } from "../rn.ts";
import { syncHealthLine } from "../../../serendipity/sync.ts";

const HOUR = 3_600_000;
const PLAYLIST = "4IRq9W1N2tOWHhH0O3vXiF";

async function answersFrom(hoursAgo: number) {
  const t = Date.now() - hoursAgo * HOUR;
  const iso = new Date(t).toISOString();
  const ymd = iso.slice(0, 10);
  const stored: Record<string, unknown> = {
    "curius:links": { items: [{ title: "a", link: "https://e.com/1", domain: "e.com", snippet: "", highlights: [], created: iso }], fetchedAt: iso },
    "github:activity:v1": {
      user: "o",
      fetchedAt: iso,
      windowDays: 30,
      since: ymd,
      prs: { total: 0, merged: 0, open: 0, repos: [] },
      issues: { total: 0, repoCount: 0, items: [] },
      commits: { total: 0, coveredSince: ymd, repos: [] },
    },
    [`tracks:${PLAYLIST}`]: {
      playlist_id: PLAYLIST,
      playlist_name: "rn",
      fetched_at: iso,
      tracks: [{ id: "a", title: "t", artists_text: "x", artists: [], duration_ms: 1 }],
    },
    "playlist-id": PLAYLIST,
    "around:report": { crawledAt: iso, results: NEIGHBORS.map((n) => ({ ...n, status: 200, title: "t" })) },
    "dyno:history": [{ ts: ymd, sha: "x", worker_gzip: 3e5, pages_br: 1e5, assets_br: 5e4 }],
  };
  const one = (key: string) => ({ value: structuredClone(stored[key] ?? null), metadata: key in stored ? { t } : null });
  const many = (keys: string | string[], pick: (key: string) => unknown) => (Array.isArray(keys) ? new Map(keys.map((k) => [k, pick(k)])) : pick(keys));
  const env = {
    RN_KV: {
      getWithMetadata: async (keys: string | string[]) => many(keys, one),
      get: async (keys: string | string[]) => many(keys, (k) => one(k).value),
      put: async () => {},
      delete: async () => {},
    },
    OUTBOUND_TRANSPORT: async () => {
      throw new Error("every source is down");
    },
    RESTORE_DB: {
      prepare: (sql: string) => ({
        all: async () => ({
          results: /FROM lens_census /.test(sql) ? [{ ts: t, ymd, host: "e.com", url: "https://e.com", tier: "open", score: 1, surfaces: "{}" }] : [],
        }),
      }),
    },
    HOST_TIMEZONE: "America/New_York",
    WORKING_HOURS_START: "9",
    WORKING_HOURS_END: "18",
    WORKING_DAYS: "1,2,3,4,5",
    SLOT_MINUTES: "30",
    BUFFER_MINUTES: "15",
    MIN_NOTICE_HOURS: "24",
    MAX_LOOKAHEAD_DAYS: "14",
    DAILY_LIMIT: "3",
    WEEKLY_LIMIT: "5",
    // No ICAL_URL, so a snapshot past its window can't be refreshed.
    BOOKINGS: { get: async () => ({ busy: [], ts: t }), put: async () => {} },
    COUNTER: { idFromName: () => "ledger", get: () => ({ fetch: async () => Response.json({ ledger: 1, ok: true, result: [] }) }) },
  };
  const waiting: Promise<unknown>[] = [];
  const ctx = { waitUntil: (p: Promise<unknown>) => waiting.push(Promise.resolve(p).catch(() => {})) };
  const sync = { at: iso, ok: true, session: "ok" as const };
  const handlers: Record<string, (request: Request) => unknown> = {
    "/reading/list.html": (r) => handleReadingList(r, env, ctx),
    "/github.json": (r) => handleGithubJson(r, env, ctx),
    "/rn/tracks": (r) => handleRnTracks(r, env, ctx),
    "/around/json": (r) => handleAroundJson(r, env, ctx),
    "/garage/dyno.json": (r) => handleDynoJson(r, env, ctx),
    "/lens/census.json": (r) => handleCensusJson(r, env),
    "/serendipity/events.html": () => new Response(syncHealthLine({ attempt: sync, lastOk: sync })),
    "/coffee/availability.json": (r) => handleCoffeeAvailability(r, env, ctx),
  };
  const out: Record<string, { status: number; body: string }> = {};
  using _ = routeFetch({ "https://raw.githubusercontent.com/oddharsh/site/perf-history/": () => new Response(null, { status: 503 }) });
  const real = globalThis.caches;
  globalThis.caches = { default: { match: async () => undefined, put: async () => {}, delete: async () => false } } as unknown as CacheStorage;
  try {
    for (const path of Object.keys(FEEDS)) {
      const response = (await handlers[path](new Request(`https://aadhar.sh${path}`))) as Response;
      out[path] = { status: response.status, body: await response.text() };
    }
    await Promise.all(waiting);
  } finally {
    globalThis.caches = real;
  }
  return out;
}

const judged = (answers: Awaited<ReturnType<typeof answersFrom>>) => Object.entries(answers).map(([path, answer]) => judgeFeed(path, answer, Date.now()));

test("every feed written minutes ago reads as young", async () => {
  // A few minutes, because coffee vouches for its calendar for 15.
  const verdicts = judged(await answersFrom(0.1));
  assert.equal(verdicts.length, 8);
  assert.deepEqual(
    verdicts.filter((v) => !v.ok),
    [],
  );
});

test("every feed whose source died 30 days ago is stale, though all but coffee still answer 200", async () => {
  const answers = await answersFrom(30 * 24);
  assert.deepEqual(
    Object.keys(answers).filter((path) => answers[path].status !== 200),
    ["/coffee/availability.json"],
  );
  assert.deepEqual(
    judged(answers).filter((v) => v.ok),
    [],
  );
});

const now = Date.parse("2027-01-10T00:00:00Z");
const says = (path: string, status: number, body: unknown) => judgeFeed(path, { status, body: typeof body === "string" ? body : JSON.stringify(body) }, now);

test("the limit is inclusive, and the first moment past it is stale", () => {
  assert.deepEqual(says("/github.json", 200, { fetchedAt: "2027-01-05T00:00:00Z" }), { path: "/github.json", ok: true, says: "5.0 days old, limit 5" });
  assert.equal(says("/github.json", 200, { fetchedAt: "2027-01-04T23:59:59Z" }).ok, false);
});

test("an empty list with today's date, a missing date and a failed read are all stale", () => {
  assert.equal(says("/reading/list.html", 200, "0 links &middot; last synced 2027-01-10").says, "no links in the list");
  assert.equal(says("/reading/list.html", 200, `<div class="rd-item"></div> last synced 2027-01-09`).ok, true);
  assert.equal(says("/rn/tracks", 200, {}).says, "carries no date");
  assert.equal(says("/rn/tracks", 200, "<html>").says, "carries no date");
  assert.equal(says("/github.json", 503, { fetchedAt: "2027-01-10T00:00:00Z" }).says, "answered 503");
  assert.equal(judgeFeed("/github.json", null, now).says, "no answer");
});

test("a crawl counts only when more than half its firms answered", () => {
  const crawl = (bad: number) =>
    says("/around/json", 200, { crawledAt: "2027-01-09T12:00:00Z", results: Array.from({ length: 20 }, (_, i) => (i < bad ? { error: "x" } : {})) });
  assert.equal(crawl(9).ok, true);
  assert.equal(crawl(10).says, "10 of 20 firms answered");
});

test("a census passes unless half its recorded scans failed", () => {
  const census = (lastSweep: unknown) => says("/lens/census.json", 200, { lastYmd: "2027-01-08", lastSweep });
  const sweep = (failed: number) => ({ recorded: 16, problems: Array.from({ length: failed }, () => ({})) });
  assert.equal(census(sweep(7)).ok, true);
  assert.equal(census(sweep(8)).says, "8 of 16 census scans failed");
  assert.equal(census(null).ok, true);
  assert.equal(census({ error: "D1 down" }).ok, true);
});

test("dyno's age comes from its newest point, whatever order they arrive in", () => {
  const points = [{ ts: "2027-01-09" }, { ts: "2026-08-01" }, { ts: null }];
  assert.equal(says("/garage/dyno.json", 200, { generated: "2027-01-10T00:00:00Z", points }).says, "1.0 days old, limit 21");
});

test("one failed Luma tick passes, and a stale or missing sync doesn't", () => {
  const line = (state: string) => says("/serendipity/events.html", 200, `<span class="sd-sync" data-sync="${state}">`).ok;
  assert.deepEqual([line("ok"), line("error"), line("stale"), line("none")], [true, true, false, false]);
  assert.equal(says("/serendipity/events.html", 200, "<html>").ok, false);
});
