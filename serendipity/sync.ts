import { esc, jsonResponse } from "../src/worker/lib/http.ts";
import { SUBREQUEST_CAP_FREE, createBudget, recordBudget } from "../src/worker/lib/budget.ts";
import type { Budget } from "../src/worker/lib/budget.ts";
import { setAttributes, span } from "../src/worker/lib/trace.ts";
import type { SpanAttrs } from "../src/worker/lib/span-vocabulary.ts";
import { asRecord, asText } from "../src/worker/lib/parse.ts";
import { db } from "./queries.ts";
import { SERENDIPITY_SYNC_LIMITS, syncEvents, GUEST_SYNC_KEY, syncGuests, syncDescriptions } from "./luma.ts";
import { enrichBatchLimit } from "./enrichment.ts";
import { adminRefusal } from "./admin.ts";

// secret-gated: POST /serendipity/sync-descriptions?key=SECRET[&n=30]
// fills up to n (default 30, max 45) missing descriptions per call.
export async function handleSyncDescriptions(request, env, d) {
  const url = new URL(request.url);
  const refused = adminRefusal(request, env);
  if (refused) return refused;
  const limit = Math.min(45, Math.max(1, parseInt(url.searchParams.get("n") || "30", 10) || 30));
  // any enabled cookie can read public event detail; use the first available.
  const set = await d.prepare("SELECT user_key, cookies_json, label FROM user_cookies WHERE enabled = 1 LIMIT 1").get();
  if (!set) return jsonResponse({ ok: false, error: "no enabled cookies" }, 400);
  const r = await syncDescriptions(d, set.user_key, set.cookies_json, limit);
  return jsonResponse({ ok: !r.error, via: set.label, ...r });
}

// secret-gated trigger: POST /serendipity/sync?key=SECRET[&event=<id>]
export async function handleSync(request, env, d) {
  const url = new URL(request.url);
  const refused = adminRefusal(request, env);
  if (refused) return refused;
  const sets = await d.prepare("SELECT user_key, cookies_json, label FROM user_cookies WHERE enabled = 1").all();
  const eventId = url.searchParams.get("event");
  const out: any[] = [];
  // A manual sync owns its whole invocation, so it gets the cap less headroom
  // rather than the sweep's share. Bounded all the same: an admin refresh of a
  // 5,000-person roster would otherwise hit the same ceiling the cron did, and
  // the marker it leaves behind lets the next tick resume where this stopped.
  // The headroom is a RESERVE because an invocation that spends its last
  // subrequest has none left to write down what it did, and both outages
  // lib/budget.ts exists for ended on exactly that call.
  const budget = createBudget(SUBREQUEST_CAP_FREE, { reserve: CRON_BUDGET_HEADROOM });
  for (const s of sets) {
    if (eventId) out.push({ label: s.label, event: eventId, ...(await syncGuests(d, eventId, s.user_key, s.cookies_json, budget)) });
    else out.push({ label: s.label, ...(await syncEvents(d, s.user_key, s.cookies_json)) });
  }
  return jsonResponse({ ok: true, results: out });
}

// ── cron: the recurring tick that keeps the pool honest ─────────────────────
// Without a recurring sync the pool refreshes only when someone re-pastes
// cookies, so production data froze at the last paste (measured 2026-07-30:
// last sync 07-11, 8 future events left, 0 "going") while the stored session
// idled toward Luma's few-weeks expiry. This tick (SYNC_SCHEDULE, wired in
// src/worker/index.ts scheduled()) re-syncs every enabled feed, refills guest
// lists for the next upcoming events, and backfills a few descriptions. It is
// also what keeps the stored session warm, and every request routes through
// cookieJar, so a rotation Luma issues mid-run lands back in D1 instead of on
// the floor.
//
// Budgeted in SUBREQUESTS: the feed pass is ≤10 fetches plus chunked D1
// batches per contributor, the upcoming sweep ≤4 events, the historical
// backfill ≤4 events, and descriptions ≤10 fetches. Failures stay per-arm: one
// restricted guest list is timestamped and the sweep advances instead of
// starving behind the same unreadable event forever.
const CRON_UPCOMING_GUEST_EVENTS = 4;
const CRON_PAST_GUEST_EVENTS = SERENDIPITY_SYNC_LIMITS.pastGuestEvents;
const CRON_DESC_LIMIT = 10;
// Workers Free allows 50 subrequests per invocation (gotcha 36). Production
// showed on 2026-10-14 that D1 calls don't count toward it, and this budget
// still reserves room for them: overcounting costs a deferred page, while
// undercounting is the outage. The two passes bracketing the roster sweep are
// already bounded -- syncEvents spends futurePages + pastPages per enabled
// cookie set, and syncDescriptions spends at most CRON_DESC_LIMIT -- so the
// sweep, the one unbounded pass, gets what those cannot claim, less headroom.
// Reserved rather than measured, because syncEvents runs first and reports no
// spend, and guessing low costs a deferred page while guessing high costs the
// whole tail of the tick. The cap is a documented plan limit rather than
// something the runtime reports: the error names no number, so re-measure this
// against the account's plan before tuning it.
// The ceiling itself is lib/budget.ts's SUBREQUEST_CAP_FREE, imported rather
// than restated; contract-the-subrequest-budget fails if this file re-declares it.
// Ten: the D1 batches, the four self-dispatches (enrich, tag, companies,
// roles) at one subrequest each, and the sync-health record's one write.
const CRON_BUDGET_HEADROOM = 10;
export function guestSweepBudget(setCount, cap = SUBREQUEST_CAP_FREE) {
  const perSet = SERENDIPITY_SYNC_LIMITS.futurePages + SERENDIPITY_SYNC_LIMITS.pastPages;
  return Math.max(0, cap - setCount * perSet - CRON_DESC_LIMIT - CRON_BUDGET_HEADROOM);
}
// Enrichment CANNOT ride this invocation. syncEvents plus the roster sweep
// already budget the 50 subrequests, and one attendee costs up to 4 ops, so even
// a batch of 6 would push the tick over and starve the roster -- which is the
// half that matters more. A self-dispatch spends ONE subrequest here and runs
// the batch in a FRESH invocation with its own ceiling. Same shape /lens uses to
// self-scan, and it costs no cron trigger, which matters because Workers Free
// caps an account at five and all five are spent (since 2026-10-14).
//
// The dispatch MUST go through the loopback binding (ctx.exports.default, which
// index.ts hands in), never the global fetch. /serendipity* is a ROUTE, and
// Cloudflare's docs say a route cannot be the target of a same-zone fetch(): the
// request skips the Worker and goes to the zone's origin, which this zone does
// not have. Production measured it: from 2026-10-02 to 10-14 all 55 tag POSTs
// answered 522 (zone analytics, requestSource edgeWorkerFetch), so no tick ever
// tagged anything. A loopback call is still one subrequest here and a fresh
// invocation there. With no loopback the dispatch skips rather than send a
// request that cannot arrive.
//
// The secret rides a header rather than the query string so it stays out of
// request logs. Failure is reported and never thrown: enrichment is the
// lower-priority half and must not redden a tick whose sweep succeeded.
// Declaring what this actually READS rather than `typeof fetch`: the full type
// drags in `preconnect`, which no caller here implements and no test should
// have to stub. The narrow shape is also the honest contract.
export type EnrichFetch = (url: string, init?: any) => Promise<{ ok: boolean; status?: number; json: () => Promise<any> }>;

export async function dispatchEnrich(env, fetchImpl: EnrichFetch | null) {
  if (!env || !env.SYNC_SECRET) return { skipped: "no SYNC_SECRET" };
  // DORMANT ON PURPOSE, owner call 2026-09-30. Production has never had
  // EXA_API_KEY, so every tick lands here and enrichment has produced nothing.
  // The owner chose to keep the path wired and switched off, over setting the
  // key or deleting the code. That makes this skip the expected production
  // state: an audit that reads it as a dropped fix should stop here. To turn it
  // on, set the secret (`bun run wrangler:site versions secret put
  // EXA_API_KEY`), declare it in cloudflare.config.ts, and deploy.
  if (!env.EXA_API_KEY) return { skipped: "EXA_API_KEY not set" };
  if (!fetchImpl) return { skipped: "no loopback binding" };
  const base = asText(env.HOST_PUBLIC_URL) ?? "https://aadhar.sh";
  const limit = enrichBatchLimit(env.ENRICH_CRON_BATCH);
  try {
    const res = await fetchImpl(`${base}/serendipity/enrich?upcoming=1&limit=${limit}`, {
      method: "POST",
      headers: { "x-sync-key": env.SYNC_SECRET },
    });
    if (!res.ok) return { error: `enrich ${res.status}` };
    const body = await res.json();
    const rows = Array.isArray(body && body.enriched) ? body.enriched : [];
    // Count outcomes rather than echo profiles: this goes on the cron log line,
    // and "0 attempted" for several ticks running is the number worth seeing.
    const by = {};
    for (const r of rows) by[r.outcome || "unknown"] = (by[r.outcome || "unknown"] || 0) + 1;
    return { attempted: rows.length, outcomes: by };
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) };
  }
}

// The tag pass rides the same door for the same reason: up to TAG_MAX Clef calls
// plus the scan and the write would not fit beside the roster sweep, and in its
// own invocation they fit with room to spare. One subrequest here, covered by
// CRON_BUDGET_HEADROOM. Reported, never thrown, like enrichment: a tick whose
// sweep succeeded must not go red because tagging could not run.
export async function dispatchTag(env, fetchImpl: EnrichFetch | null) {
  if (!env || !env.SYNC_SECRET) return { skipped: "no SYNC_SECRET" };
  if (!env.AI) return { skipped: "no AI binding" };
  if (!fetchImpl) return { skipped: "no loopback binding" };
  const base = asText(env.HOST_PUBLIC_URL) ?? "https://aadhar.sh";
  try {
    const res = await fetchImpl(`${base}/serendipity/tag`, {
      method: "POST",
      headers: { "x-sync-key": env.SYNC_SECRET },
    });
    if (!res.ok) return { error: `tag ${res.status}` };
    const body = await res.json();
    // The handler can skip too (tagEvents with no AI binding in ITS env), and a
    // skip read as four nulls looks like a pass that found nothing to tag.
    const skipped = asText(body?.skipped);
    if (skipped) return { skipped };
    // Counts only, for the cron log line. `failed` is keyed by cause, so a
    // missing gateway or a spent allocation reads by its code rather than as zero tags.
    return { asked: body?.asked ?? null, tagged: body?.tagged ?? null, failed: body?.failed ?? null, remaining: body?.remaining ?? null };
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) };
  }
}

// The bio passes, through the same door for the same reasons as dispatchTag:
// one subrequest each here, and each pass in its own invocation. `named` and
// `stated` are each pass's count of answers the roster will use.
const BIO_PASS_COUNT = { companies: "named", roles: "stated" } as const;
export async function dispatchBioPass(env, fetchImpl: EnrichFetch | null, pass: keyof typeof BIO_PASS_COUNT) {
  if (!env || !env.SYNC_SECRET) return { skipped: "no SYNC_SECRET" };
  if (!env.AI) return { skipped: "no AI binding" };
  if (!fetchImpl) return { skipped: "no loopback binding" };
  const base = asText(env.HOST_PUBLIC_URL) ?? "https://aadhar.sh";
  try {
    const res = await fetchImpl(`${base}/serendipity/${pass}`, {
      method: "POST",
      headers: { "x-sync-key": env.SYNC_SECRET },
    });
    if (!res.ok) return { error: `${pass} ${res.status}` };
    const body = await res.json();
    const skipped = asText(body?.skipped);
    if (skipped) return { skipped };
    const count = BIO_PASS_COUNT[pass];
    return { asked: body?.asked ?? null, [count]: body?.[count] ?? null, failed: body?.failed ?? null, remaining: body?.remaining ?? null };
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) };
  }
}

export async function selectCronGuestEvents(D) {
  // The two slices share only the clock and cannot affect each other. Keep their
  // independent caps and ordering, but send both prepared reads in one D1 batch
  // so the cron pays one binding call and one latency window rather than two.
  // datetime() normalizes the mixed start_at formats in this table (ISO-with-T
  // from Luma, space-separated from SQLite) — a bare string compare would sort
  // "…T16:00" after "… 21:00" and let same-day past events shadow real ones.
  const [soonResult, pastResult] = await D.batch([
    D.prepare(
      `SELECT id FROM events WHERE user_status = 'going' AND start_at IS NOT NULL AND datetime(start_at) >= datetime('now') ORDER BY datetime(start_at) ASC LIMIT ?`,
    ).bind(CRON_UPCOMING_GUEST_EVENTS),
    // Completed past rosters are immutable. Unattempted ones lead; restricted or
    // transient failures fall to the back and are retried oldest-attempt first
    // only after the sweep has made progress through the rest of the history.
    D.prepare(
      `SELECT e.id FROM events e
         LEFT JOIN settings gs ON gs.key = ? || e.id
        WHERE e.user_status = 'going' AND e.start_at IS NOT NULL
          AND datetime(e.start_at) < datetime('now')
          AND (gs.value IS NULL OR gs.value NOT LIKE 'ok:%')
        ORDER BY (gs.updated_at IS NULL) DESC, datetime(gs.updated_at) ASC, datetime(e.start_at) DESC
        LIMIT ?`,
    ).bind(GUEST_SYNC_KEY, CRON_PAST_GUEST_EVENTS),
  ]);
  const soon = soonResult.results || [];
  const past = pastResult.results || [];
  // Upcoming first, then past: `soon` is what someone is about to walk into and
  // a past roster is immutable backfill nobody reads under time pressure, so the
  // backfill takes the remainder and stops when the remainder is gone.
  return [...soon, ...past];
}

// ── sync health ──────────────────────────────────────────────────────────────
// Until 2026-09-30 a broken Luma sync and a quiet week looked identical: the
// tick wrote one log line, Workers Logs keeps three days of it, and the only
// span was the cron wrapper, which reads green whenever nothing throws. A Luma
// 401 never throws (syncEvents returns it), so a dead session was a green span
// four times a day. Three things close that:
//
//   1. `serendipity.sync`, a span carrying what the tick did and whether the
//      session still works, with every unknown number left off rather than 0.
//   2. A record of the last attempt and the last success in `settings`,
//      written on every run including one that throws, so the state outlives
//      the log retention window.
//   3. A line on the dashboard reading that record, flagged stale once the
//      last success is older than two ticks.

// The schedule this job runs on. cloudflare.config.ts declares the trigger and
// a contract test holds the two equal, since a Worker cannot read its own cron
// list at runtime and a stale threshold built on the wrong interval would cry
// wolf (or stay quiet) for the whole difference.
export const SYNC_SCHEDULE = "23 */6 * * *";

/** The gap between fires of a cron expression's hour field, in ms. */
export function scheduleIntervalMs(expr: string): number {
  const hour = String(expr).trim().split(/\s+/)[1] ?? "";
  const step = /^\*\/(\d+)$/.exec(hour);
  if (step) return Number(step[1]) * 3_600_000;
  if (hour === "*") return 3_600_000;
  return 24 * 3_600_000;
}

/** Twice the interval: one missed tick is a wobble, two is a broken sync. */
export const SYNC_STALE_MS = 2 * scheduleIntervalMs(SYNC_SCHEDULE);

export const SYNC_ATTEMPT_KEY = "serendipity_sync_last_attempt";
export const SYNC_OK_KEY = "serendipity_sync_last_ok";

/** What one tick did, in the shape both the span and the settings record use. */
export type SyncRecord = {
  at: string;
  ok: boolean;
  error?: string;
  // "ok" every set synced, "rejected" Luma answered 401/403 to a stored
  // session, "error" anything else failed, "none" no set was enabled.
  session: "ok" | "rejected" | "error" | "none";
  sets?: number;
  jar_written?: boolean;
  events_fetched?: number;
  events_new?: number;
  events_updated?: number;
  event_pages?: number;
  guest_events?: number;
  guests_synced?: number;
  guest_errors?: number;
  guest_partial?: number;
  guest_skipped?: number;
  fetches?: number;
  budget?: number;
  budget_exhausted?: boolean;
  descriptions_filled?: number;
  descriptions_remaining?: number;
  enrich?: string;
  tag?: string;
};

const SYNC_ERROR_MAX = 200;
const truncate = (m: string) => (m.length > SYNC_ERROR_MAX ? `${m.slice(0, SYNC_ERROR_MAX - 1)}…` : m);
const errorText = (err: unknown) => truncate(err instanceof Error ? err.message : String(err));
const sumOf = (rows: any[], key: string): number | undefined => {
  const vals = rows.map((r) => r?.[key]).filter((v) => Number.isFinite(v));
  return vals.length ? vals.reduce((a, b) => a + b, 0) : undefined;
};

// A dispatch result in a few words, for a span attribute and the record.
function dispatchText(r): string | undefined {
  if (!r) return undefined;
  if (r.skipped) return `skipped: ${r.skipped}`;
  if (r.error) return truncate(`error: ${r.error}`);
  if (Number.isFinite(r.attempted)) return `attempted ${r.attempted}`;
  if (Number.isFinite(r.tagged)) return `tagged ${r.tagged}`;
  return undefined;
}

/**
 * Fold one tick's working state into its record. Pure, so the ok and session
 * rules are testable without a D1.
 *
 * `ok` means the pool refreshed: at least one enabled set synced its events and
 * nothing threw. A restricted guest list or a failed description fetch leaves
 * it true, since those are per-event and already recorded per event.
 */
export function summarizeSync(input: { at: string; out: any; sets: number | null; budget: Budget | null; thrown: unknown; halt?: string }): SyncRecord {
  const { at, out, sets, budget, thrown, halt } = input;
  const events: any[] = out?.events ?? [];
  const failed = events.filter((e) => e.error);
  const synced = events.filter((e) => !e.error);
  const rejected = failed.some((e) => /^Luma (401|403)\b/.test(String(e.error)));
  let session: SyncRecord["session"];
  if (sets === 0) session = "none";
  else if (rejected) session = "rejected";
  else if (failed.length || thrown || sets === null) session = "error";
  else session = "ok";

  const fetched = sumOf(synced, "synced");
  const added = synced.length && synced.every((e) => Number.isFinite(e.new)) ? sumOf(synced, "new") : undefined;
  const guests: any[] = out?.guests ?? [];
  let error: string | undefined;
  if (thrown) error = errorText(thrown);
  else if (halt) error = halt;
  else if (failed.length) error = truncate(`${failed.length} of ${events.length} set(s) failed: ${failed[0].error}`);

  // A tick that never reached the roster pass says nothing about guests, so
  // those stay undefined rather than reading as a sweep that found nothing.
  const swept = budget !== null && !thrown && !halt;
  const desc = out?.descriptions;
  return {
    at,
    ok: !thrown && !halt && synced.length > 0,
    error,
    session,
    sets: sets ?? undefined,
    jar_written: events.length ? events.some((e) => e.jarWritten) : undefined,
    events_fetched: fetched,
    events_new: added,
    events_updated: fetched !== undefined && added !== undefined ? Math.max(0, fetched - added) : undefined,
    event_pages: sumOf(events, "pages"),
    guest_events: swept ? guests.length : undefined,
    guests_synced: swept
      ? (sumOf(
          guests.filter((g) => !g.error),
          "synced",
        ) ?? 0)
      : undefined,
    guest_errors: swept ? guests.filter((g) => g.error).length : undefined,
    guest_partial: swept ? guests.filter((g) => g.partial).length : undefined,
    guest_skipped: swept ? out.skipped.length : undefined,
    fetches: budget ? budget.spent : undefined,
    budget: budget ? budget.limit : undefined,
    budget_exhausted: budget ? budget.exhausted : undefined,
    descriptions_filled: desc && !desc.error ? desc.filled : undefined,
    descriptions_remaining: desc && !desc.error ? desc.remaining : undefined,
    enrich: dispatchText(out?.enrich),
    tag: dispatchText(out?.tag),
  };
}

/** The record as span attributes under `serendipity.`; undefined stays off the span. */
export function syncSpanAttrs(r: SyncRecord): SpanAttrs<"serendipity.sync"> {
  const attrs: SpanAttrs<"serendipity.sync"> = {};
  for (const [k, v] of Object.entries(r)) {
    if (k !== "at") attrs[`serendipity.${k}`] = v;
  }
  return attrs;
}

// Both keys in ONE batch, so the record costs one subrequest. The success key is
// written only on success, which is what lets the dashboard tell "the last run
// failed" from "nothing has worked for two days".
async function writeSyncRecord(d, r: SyncRecord) {
  const upsert = `INSERT INTO settings (key,value,updated_at) VALUES (?,?,datetime('now'))
     ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=datetime('now')`;
  const value = JSON.stringify(r);
  const S = [d.stmt(upsert, SYNC_ATTEMPT_KEY, value)];
  if (r.ok) S.push(d.stmt(upsert, SYNC_OK_KEY, value));
  await d.batch(S);
}

/** Both records, or nulls. Unparseable JSON reads as missing. */
export async function readSyncHealth(d): Promise<{ attempt: SyncRecord | null; lastOk: SyncRecord | null }> {
  const rows = await d.prepare(`SELECT key, value FROM settings WHERE key IN (?, ?)`).all(SYNC_ATTEMPT_KEY, SYNC_OK_KEY);
  const parse = (key: string): SyncRecord | null => {
    const row = rows.find((x) => x.key === key);
    if (!row) return null;
    try {
      const rec = asRecord(JSON.parse(row.value));
      return rec && asText(rec.at) ? (rec as SyncRecord) : null;
    } catch {
      return null;
    }
  };
  return { attempt: parse(SYNC_ATTEMPT_KEY), lastOk: parse(SYNC_OK_KEY) };
}

function agoText(ms: number): string {
  const min = Math.max(0, Math.floor(ms / 60_000));
  if (min < 1) return "just now";
  if (min < 60) return `${min} min ago`;
  const h = Math.floor(min / 60);
  if (h < 48) return `${h}h ago`;
  return `${Math.floor(h / 24)}d ago`;
}

// The public reason, never the raw message: a Luma error carries 200 bytes of
// its response body, which belongs in the record and the span and not on a page.
function publicSyncError(r: SyncRecord): string {
  if (r.session === "rejected") return "Luma refused the stored session";
  if (r.session === "none") return "no contributor feed is enabled";
  return "the sync failed";
}

/**
 * The dashboard's sync line. `data-sync` is ok, error, stale or none, so the
 * state is one attribute for anything reading the island. Stale wins over a
 * single failed tick, because stale is the state that needs a person.
 */
export function syncHealthLine(h: { attempt: SyncRecord | null; lastOk: SyncRecord | null }, now = Date.now()): string {
  const { attempt, lastOk } = h;
  if (!attempt) return `<span class="sd-sync" data-sync="none">No Luma sync recorded yet.</span>`;
  const attemptAt = Date.parse(attempt.at);
  const okAt = lastOk ? Date.parse(lastOk.at) : NaN;
  const stale = !Number.isFinite(okAt) || now - okAt > SYNC_STALE_MS;
  const when = Number.isFinite(attemptAt) ? agoText(now - attemptAt) : "at an unknown time";
  const n = attempt.events_fetched;
  const count = Number.isFinite(n) ? `, ${n} event${n === 1 ? "" : "s"}` : "";
  const result = attempt.ok ? `ok${count}` : `error (${publicSyncError(attempt)})`;
  let tail = "";
  if (stale) {
    tail = Number.isFinite(okAt) ? ` <b>Stale:</b> the last good sync was ${esc(agoText(now - okAt))}.` : ` <b>Stale:</b> no sync has succeeded yet.`;
  }
  const state = stale ? "stale" : attempt.ok ? "ok" : "error";
  return `<span class="sd-sync" data-sync="${state}">Last Luma sync ${esc(when)}: ${esc(result)}.${tail}</span>`;
}

// The whole tick runs inside `serendipity.sync` and returns its record. Every
// early exit sets `halt` instead of returning, so the record and the span are
// written on each path, and a throw is caught only to be recorded and rethrown.
export async function cronSerendipity(env, selfFetch: EnrichFetch | null = null) {
  return span("serendipity.sync", async (s) => {
    const d = db(env);
    const at = new Date().toISOString();
    // `descriptions`, `enrich`, `tag`, `companies` and `roles` are filled after the
    // roster loop, so all five are declared here rather than bolted on: an object literal's shape is
    // fixed at the literal in TypeScript, and this is the log line's whole schema.
    const out: {
      events: any[];
      guests: any[];
      skipped: any[];
      descriptions: any;
      enrich?: any;
      tag?: any;
      companies?: any;
      roles?: any;
    } = { events: [], guests: [], skipped: [], descriptions: null };
    let sets: number | null = null;
    let budget: Budget | null = null;
    let halt: string | undefined;
    let thrown: unknown = null;
    try {
      const enabled = await d.prepare("SELECT user_key, cookies_json, label FROM user_cookies WHERE enabled = 1").all();
      sets = enabled.length;
      if (!enabled.length) {
        halt = "no enabled cookie sets";
        console.log(JSON.stringify({ cron: "serendipity", skipped: halt }));
      } else {
        // One budget for the whole sweep, so no single roster can spend the tick.
        const sweep = createBudget(guestSweepBudget(enabled.length));
        for (const c of enabled) out.events.push({ label: c.label, ...(await syncEvents(d, c.user_key, c.cookies_json)) });
        // Re-read the sets before the guest pass: if syncEvents absorbed a rotation,
        // the pass after it must send what Luma just issued, never the old snapshot.
        const fresh = await d.prepare("SELECT user_key, cookies_json, label FROM user_cookies WHERE enabled = 1").all();
        if (!fresh.length) halt = "cookie sets were disabled mid-sync";
        else {
          budget = sweep;
          for (const ev of await selectCronGuestEvents(d.raw)) {
            if (sweep.left <= 0) {
              out.skipped.push(ev.id);
              continue;
            }
            // first set that can read this list wins; with one contributor that is one
            // try, and a restricted list falls through to the next set rather than dying.
            let r: { error?: string; synced?: number; skipped?: string } = { error: "no readable cookie set" };
            for (const c of fresh) {
              r = await syncGuests(d, ev.id, c.user_key, c.cookies_json, sweep);
              if (!r.error) break;
            }
            if (r.skipped) out.skipped.push(ev.id);
            else out.guests.push({ event: ev.id, ...r });
          }
          out.descriptions = await syncDescriptions(d, fresh[0].user_key, fresh[0].cookies_json, CRON_DESC_LIMIT);
          // last, and each in its own invocation: see dispatchEnrich and dispatchTag.
          out.enrich = await dispatchEnrich(env, selfFetch);
          // after descriptions on purpose: an event is only owed a tag once its
          // description has been attempted, so this tick's backfill is taggable now.
          out.tag = await dispatchTag(env, selfFetch);
          // after the roster sweep, so this tick's new guests are already in the pool.
          out.companies = await dispatchBioPass(env, selfFetch, "companies");
          out.roles = await dispatchBioPass(env, selfFetch, "roles");
          // fetches + budget_exhausted are the two numbers that were missing while the
          // sweep was silently overspending. An exhausted budget is normal on a tick
          // holding a large roster; it is a problem only when it never clears.
          console.log(
            JSON.stringify({
              cron: "serendipity",
              ...out,
              fetches: sweep.spent,
              budget_exhausted: sweep.exhausted,
              budget_overrun: sweep.overrun,
            }),
          );
        }
      }
    } catch (err) {
      thrown = err;
    }
    const record = summarizeSync({ at, out, sets, budget, thrown, halt });
    setAttributes(s, syncSpanAttrs(record));
    if (budget) recordBudget(s, budget);
    // A failure to WRITE is logged and never replaces the error that got here.
    try {
      await writeSyncRecord(d, record);
    } catch (err) {
      console.log(JSON.stringify({ cron: "serendipity", record_write_failed: errorText(err) }));
    }
    // oxlint-disable-next-line typescript/only-throw-error -- rethrows what the catch above caught, unchanged, so the cron's error keeps its own stack
    if (thrown) throw thrown;
    return record;
  });
}
