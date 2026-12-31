import { BOT_NAME, BOT_UA, SIG_AGENT, botRobotsPolicy, BotPolicyError } from "./lib/botauth.ts";
import { CHANGE_RADAR_LIMITS, clampParam } from "./lib/api-limits.ts";
import { cachedRender, edgeKey, withWeakEtag } from "./lib/cache.ts";
import { crawlDocument, mapWithConcurrency } from "./lib/crawl.ts";
import { lunaPage } from "./lib/chrome.ts";
import { html, unsafeHtml } from "./lib/html.ts";
import { PENDING, isPending, island, islandResponse, islandScript } from "./lib/island.ts";
import { esc, extractMeta, isOwnerBust, jsonResponse } from "./lib/http.ts";
import { compareCodepoints } from "./lib/text.ts";
import { SUBREQUEST_CAP_FREE, createBudget, meteredTransport, recordBudget } from "./lib/budget.ts";
import { span } from "./lib/trace.ts";
import { AROUND_SNAPSHOT_URL } from "./routes.ts";

// the neighborhood — VC homepages worth checking in on. just funds
// whose work i follow; the dashboard is mostly an excuse to point a branded
// crawler at something interesting.
//
// each url is the POST-REDIRECT one: whatever `curl -L` settles on, apex or
// www, is what goes here. a neighbor costs 2 of the crawl's 48 requests, and one
// that redirects to another host costs 5, so 2 of those fit and a third drops a
// fund from the page, as it did every night from 2026-12-04 to 2026-12-26.
// verify with:
//   curl -sIL -o /dev/null -w '%{num_redirects} %{url_effective}\n' <url>
// last swept 2026-12-26 (a16zcrypto.com -> a16zfrontier.com, the "a16z crypto"
// -> "a16z Frontier" rebrand; www.dragonfly.xyz -> dragonfly.com; pacecapital
// apex -> www).
export const NEIGHBORS = [
  { name: "Paradigm", url: "https://www.paradigm.xyz/" },
  { name: "a16z Frontier", url: "https://a16zfrontier.com/" },
  { name: "Polychain Capital", url: "https://polychain.capital/" },
  { name: "Multicoin Capital", url: "https://multicoin.capital/" },
  { name: "Variant Fund", url: "https://variant.fund/" },
  { name: "Dragonfly", url: "https://dragonfly.com/" },
  { name: "Electric Capital", url: "https://www.electriccapital.com/" },
  { name: "1confirmation", url: "https://www.1confirmation.com/" },
  { name: "Standard", url: "https://www.standardvc.com/" },
  { name: "Union Square Ventures", url: "https://www.usv.com/" },
  { name: "Archetype", url: "https://www.archetype.fund/" },
  { name: "Pace Capital", url: "https://www.pacecapital.com/" },
  { name: "Thrive Capital", url: "https://www.thrivecap.com/" },
  { name: "Sequoia Capital", url: "https://sequoiacap.com/" },
  { name: "Founders Fund", url: "https://foundersfund.com/" },
  { name: "Hummingbird", url: "https://www.hummingbird.vc/" },
  { name: "Benchmark", url: "https://www.benchmark.com/" },
  { name: "Index Ventures", url: "https://www.indexventures.com/" },
  { name: "Ribbit Capital", url: "https://www.ribbitcap.com/" },
  { name: "Topology", url: "https://www.topology.vc/" },
];

// ── /around ─────────────────────────────────────────────────────────
// what's going on in the VC neighborhood, as of the last CRON crawl.
// The request path only READS the snapshot: no visitor, crawler, or speculative
// prerender can make this site fetch 20 third-party homepages, which is what
// lets /around join the prerender set with every other page. The crawl runs on
// the schedule in cloudflare.config.ts (cronAround, via index.ts's scheduled handler).
// The page itself is a built file served by index.ts (routeAround); its crawl
// half is renderAroundSnapshot below. The JSON twin keeps its own bust.
export async function handleAroundJson(request, env, ctx, url = new URL(request.url)) {
  const isBust = await isOwnerBust(request, env);
  const render = async () => {
    const report = await readAroundReport(request, env);
    if (!report) {
      // 503 pending is never cached (cachedRender only stores 200) — a snapshot
      // that appears next cron won't be shadowed by a pinned "pending".
      // retry-after tracks the crawl cadence, which became daily on 2026-08-14.
      // Only reachable before the first successful crawl ever: after that a
      // snapshot exists and an all-error crawl deliberately will not clear it.
      return jsonResponse(
        { pending: true, note: "no snapshot yet; the daily crawl hasn't run" },
        503,
        { "retry-after": "86400", "x-robots-tag": "noindex" },
        { pretty: false },
      );
    }
    return jsonResponse(report, 200, {
      "cache-control": "public, max-age=60, s-maxage=300",
      "x-robots-tag": "noindex",
    });
  };
  return isBust ? render() : cachedRender(request, env, ctx, "/around/json", render);
}

const AROUND_KEY = "around:report";
const AROUND_HISTORY_TABLE = "around_crawl_history";

// D1's exec() SPLITS ITS INPUT ON NEWLINES and runs each line as a statement,
// so it can only ever take one-line statements. A multi-line CREATE TABLE
// handed to exec() fails with `D1_EXEC_ERROR: Error in line 1: ... incomplete
// input`, and from 2026-08-18 until 2026-08-28 that meant the table never
// existed in production while every crawl wrote zero history rows. Measured
// against a local D1 with both controls: exec() of one single-line statement
// reports `{count:1}`, and of two single-line statements `{count:2}`.
//
// batch() rather than a prepare().run() loop (webmention.ts's ensureTable has
// one statement and so faces no choice): persistAroundHistory sends this DDL,
// the observations, and retention cleanup in one ordered, atomic D1 call, so
// the table can never be visible without its indexes or a partial crawl.
const AROUND_HISTORY_DDL = [
  `CREATE TABLE IF NOT EXISTS ${AROUND_HISTORY_TABLE} (
      target TEXT NOT NULL,
      name TEXT NOT NULL,
      observed_at INTEGER NOT NULL,
      status INTEGER,
      final_url TEXT,
      title TEXT,
      description TEXT,
      content_type TEXT,
      server TEXT,
      last_modified TEXT,
      body_hash TEXT,
      bytes_read INTEGER,
      truncated INTEGER NOT NULL DEFAULT 0,
      robots TEXT,
      skipped TEXT,
      error TEXT,
      PRIMARY KEY (target, observed_at)
    )`,
  `CREATE INDEX IF NOT EXISTS idx_around_crawl_history_time
      ON ${AROUND_HISTORY_TABLE} (observed_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_around_crawl_history_target_time
      ON ${AROUND_HISTORY_TABLE} (target, observed_at DESC)`,
];

// Persist only normalized observations and the digest of the bounded body
// sample. The raw third-party response never enters D1.
export async function persistAroundHistory(env, report) {
  if (!env.RESTORE_DB || !report || !Array.isArray(report.results)) return { ok: false, reason: "unconfigured" };
  try {
    const db = env.RESTORE_DB;
    const observedAt = Date.parse(report.crawledAt) || Date.now();
    const inserts = report.results.map((row) =>
      db
        .prepare(
          `INSERT OR REPLACE INTO ${AROUND_HISTORY_TABLE}
       (target, name, observed_at, status, final_url, title, description, content_type,
        server, last_modified, body_hash, bytes_read, truncated, robots, skipped, error)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(
          row.url || "",
          row.name || "",
          observedAt,
          row.status ?? null,
          row.finalUrl || null,
          row.title || null,
          row.description || null,
          row.contentType || null,
          row.server || null,
          row.lastModified || null,
          row.bodyHash || null,
          row.bytesRead ?? null,
          row.truncated ? 1 : 0,
          row.robots || null,
          row.skipped || null,
          row.error || null,
        ),
    );
    // Keep the history explainable without letting a frequent cron grow D1
    // forever. The public reader still uses a small recent window. D1 executes
    // a batch in order, so the DDL remains ahead of writes and cleanup remains
    // behind them while all three stages share one database round trip.
    const retention = db.prepare(`DELETE FROM ${AROUND_HISTORY_TABLE} WHERE observed_at < ?`).bind(Date.now() - 90 * 24 * 60 * 60 * 1000);
    await db.batch([...AROUND_HISTORY_DDL.map((sql) => db.prepare(sql)), ...inserts, retention]);
    return { ok: true, written: inserts.length };
  } catch (e) {
    return { ok: false, reason: String(e?.message || e) };
  }
}

const CHANGE_FIELDS = [
  ["status", "status"],
  ["final_url", "final_url"],
  ["title", "title"],
  ["description", "description"],
  ["content_type", "content_type"],
  ["robots", "robots"],
  ["skipped", "skipped"],
  ["error", "error"],
];

function changeSeverity(changes, current) {
  if (changes.some((change) => change.field === "status" || change.field === "error")) return "high";
  if (changes.some((change) => ["content", "title", "description", "final_url"].includes(change.field))) return "medium";
  if (changes.some((change) => ["robots", "skipped"].includes(change.field))) return "medium";
  return current?.truncated ? "medium" : "low";
}

export function diffAroundRows(current, previous) {
  if (!current || !previous) return [];
  const changes: { field: string; before?: unknown; after?: unknown; detail?: string }[] = [];
  for (const [field, key] of CHANGE_FIELDS) {
    const before = previous[key] ?? null;
    const after = current[key] ?? null;
    if (before !== after) changes.push({ field, before, after });
  }
  const liveCurrent = !current.error && current.status >= 200 && current.status < 400;
  const livePrevious = !previous.error && previous.status >= 200 && previous.status < 400;
  if (liveCurrent && livePrevious && current.body_hash && previous.body_hash && current.body_hash !== previous.body_hash) {
    changes.push({ field: "content", detail: "bounded response sample changed" });
  }
  return changes;
}
// requestedLimit takes whatever a query string hands over, which is why the
// body coerces with `Number(x) || 50`. The annotation says so; the default
// alone would have tsc infer number and reject its only caller.
export async function readAroundChanges(env, requestedLimit: string | number | null = CHANGE_RADAR_LIMITS.limitDefault) {
  const limit = clampParam(requestedLimit, CHANGE_RADAR_LIMITS.limitDefault, CHANGE_RADAR_LIMITS.limitMax);
  if (!env.RESTORE_DB) {
    return { ok: true, available: false, changes: [], note: "change history is not configured on this deployment" };
  }
  let rows;
  try {
    // The latest 200 rows cover several complete daily snapshots for the
    // current shortlist without making the public request scan the whole table.
    const result = await env.RESTORE_DB.prepare(
      `SELECT target, name, observed_at, status, final_url, title, description,
              content_type, body_hash, robots, skipped, error
         FROM ${AROUND_HISTORY_TABLE}
        ORDER BY observed_at DESC
        LIMIT 200`,
    ).all();
    rows = result.results || [];
  } catch (e) {
    // Before the first cron run the lazy table does not exist yet. That is a
    // valid empty state, not a broken public endpoint.
    if (/no such table|does not exist/i.test(String(e?.message || e))) {
      return { ok: true, available: true, changes: [], note: "change history starts with the next scheduled crawl" };
    }
    throw e;
  }

  const byTarget = new Map();
  for (const row of rows) {
    const list = byTarget.getOrInsertComputed(row.target, () => []);
    if (list.length < 2) list.push(row);
  }
  const changes: {
    target: unknown;
    name: unknown;
    observedAt: string;
    previousObservedAt: string;
    ageMs: number;
    severity: string;
    changes: ReturnType<typeof diffAroundRows>;
  }[] = [];
  let latestObservedAt = 0;
  for (const [target, list] of byTarget) {
    if (list[0]) latestObservedAt = Math.max(latestObservedAt, Number(list[0].observed_at) || 0);
    if (list.length < 2) continue;
    const current = list[0];
    const previous = list[1];
    const fields = diffAroundRows(current, previous);
    if (!fields.length) continue;
    changes.push({
      target,
      name: current.name,
      observedAt: new Date(current.observed_at).toISOString(),
      previousObservedAt: new Date(previous.observed_at).toISOString(),
      ageMs: Math.max(0, Date.now() - Number(current.observed_at || Date.now())),
      severity: changeSeverity(fields, current),
      changes: fields,
    });
  }
  changes.sort((a, b) => compareCodepoints(b.observedAt, a.observedAt));
  return {
    ok: true,
    available: true,
    latestObservedAt: latestObservedAt ? new Date(latestObservedAt).toISOString() : null,
    targetCount: byTarget.size,
    changes: changes.slice(0, limit),
  };
}

export async function handleAroundChangesJson(request, env, _ctx?, url = new URL(request.url)) {
  try {
    const payload = await readAroundChanges(env, url.searchParams.get("limit"));
    return jsonResponse(payload, 200, {
      "cache-control": "public, max-age=60, s-maxage=300",
      "x-robots-tag": "noindex",
    });
  } catch (e) {
    // The detail goes to Workers Logs, never the body: this 503 is edge-cached
    // for everyone, and a D1 message can name tables, columns and SQL.
    console.error("around/changes.json: history read failed", e);
    return jsonResponse({ ok: false, available: false, changes: [], error: "change history is temporarily unavailable" }, 503, {
      "cache-control": "public, max-age=30, must-revalidate",
      "x-robots-tag": "noindex",
    });
  }
}

// cron entry: crawl the neighborhood and persist the snapshot. Runs on the DAILY
// 41 5 outbound tick, which it has had to itself since the webmention pass moved
// to 53 5 on 2026-10-14 (lib/cron.ts has the subrequest numbers). See
// cloudflare.config.ts for why the crawl may never move back onto the request path.
//
// A crawl where EVERY neighbor errored stores nothing, so the last good snapshot
// keeps serving. results.length is always NEIGHBORS.length (one row per
// neighbor, success or error), so the check looks for a non-error row. The
// owner's bust (bustAround) answers to the same rule.
const isPublishable = (report) => !!(report && Array.isArray(report.results) && report.results.some((r) => !r.error));

export async function cronAround(env) {
  const report = await runAround(env);
  // the snapshot write is conditional: an all-error crawl deliberately does NOT
  // overwrite the last-good snapshot. Worth recording, because "the page still
  // shows last week" is then a fact about this branch rather than a mystery.
  const publishable = isPublishable(report) && !!env.RN_KV;
  if (publishable) {
    await span("around.publish", () => env.RN_KV.put(AROUND_KEY, JSON.stringify(report)));
  }
  // The result is READ rather than returned into the void. persistAroundHistory
  // catches everything so a history failure cannot cost the crawl, and that catch
  // is what hid the 2026-08 CREATE TABLE failure for 10 days. A cron has no
  // response and no visitor to complain, so the span is the one place the answer
  // can land. `unconfigured` is a legitimate state (no RESTORE_DB, which is every
  // local dev run) and is reported as itself rather than as a failure.
  await span("around.persist_history", async (s) => {
    s.setAttribute("around.snapshot_published", publishable);
    const out = await persistAroundHistory(env, report);
    const unconfigured = !out.ok && out.reason === "unconfigured";
    s.setAttribute("around.outcome", out.ok ? "persisted" : unconfigured ? "unconfigured" : "persist_failed");
    if (out.ok) s.setAttribute("around.history_written", out.written);
    else if (!unconfigured) s.setAttribute("around.error", out.reason);
    return out;
  });
}

// ?bust=SECRET stays as the owner's force-refresh: the one request-path caller
// still allowed to crawl, because it authenticates as the owner. It replaces the
// snapshot only when the crawl is publishable, like the cron. Until 2026-11-06 it
// deleted the KV key before crawling and returned whatever came back, so a bust
// during a neighbor outage served an all-error table and pinned it at the edge.
async function bustAround(env) {
  const report = await runAround(env);
  if (!isPublishable(report)) return { report: await readSnapshot(env), published: false };
  if (env.RN_KV) await env.RN_KV.put(AROUND_KEY, JSON.stringify(report));
  return { report, published: true };
}

async function readAroundReport(request, env) {
  if (await isOwnerBust(request, env)) return (await bustAround(env)).report;
  return readSnapshot(env);
}

async function readSnapshot(env) {
  // cacheTtl 1800: cronAround rewrites this key once a DAY, so half an hour is 2%
  // of the snapshot's own cadence and the page already says "as of the last cron
  // crawl". It has to exceed 300 to buy anything at all, because the snapshot
  // island and /around/json both sit behind cachedRender at s-maxage=300 and this read only
  // runs on an edge miss, so a shorter window would expire alongside the render it
  // was meant to skip ahead of. A publishable ?bust= renders from its own fresh
  // crawl rather than from KV, so the person who ran it is never the one reading
  // stale; other colos catch up as their own cacheTtl lapses.
  try {
    const report = env.RN_KV ? await env.RN_KV.get(AROUND_KEY, { type: "json", cacheTtl: 1800 }) : null;
    return report && Array.isArray(report.results) ? report : null;
  } catch {
    return null;
  }
}

// Traced per neighbor, with a rollup on the parent. This is the job where
// tracing earns the most, because every degradation mode here is DESIGNED to be
// quiet: a disallowing robots.txt is a legitimate skipped row, and an
// unreachable one is deliberately recorded as an error precisely so it does NOT
// overwrite the last-good snapshot. Both are correct, and both mean a neighbor
// that has silently stopped being crawled looks identical to one that is fine
// until somebody reads the JSON row by row. The rollup (`around.crawled` /
// `.skipped` / `.errored`) makes "twenty neighbors, three of them dark for a
// month" a number on one span.
export async function runAround(env) {
  return span("around.crawl", (s) => runAroundInner(env, s), { "around.neighbors": NEIGHBORS.length });
}

// THE CRAWL'S SHARE OF ITS INVOCATION, and the bound that decides whether the
// history row gets written at all. Each neighbor costs a robots.txt read and a
// page read, so twenty cost 40 before any redirect, and every redirect hop is
// one more. Workers Free refuses the 51st, and until 2026-10-14 this crawl
// shared its invocation with webmention-send, whose own budget is 40: the
// refusal landed on whichever neighbors came last. Where it landed inside the
// page read, the row became an error. Where it landed on a robots gate, the
// gate rethrew it (botauth.ts does, on purpose, for census), the whole crawl
// rejected, and neither the KV snapshot nor the history batch ran. Analytics
// show that invocation at exactly 50 subrequests every day from 2026-09-14,
// ending in scriptThrewException on most of them, and 25 of the 28 days before
// the split have no history row.
//
// So the crawl now runs alone on its tick (lib/cron.ts) and meters every hop
// through a ledger (lib/budget.ts meteredTransport). The reserve holds two back
// for the snapshot put and the history batch. Measured in production, neither
// counts against the 50, so the reserve is insurance rather than a requirement.
export const AROUND_SUBREQUEST_RESERVE = 2;
export const AROUND_SUBREQUEST_LIMIT = SUBREQUEST_CAP_FREE - AROUND_SUBREQUEST_RESERVE;

async function runAroundInner(env, sCrawl) {
  const budget = createBudget(SUBREQUEST_CAP_FREE, { reserve: AROUND_SUBREQUEST_RESERVE });
  // botRobotsPolicy and crawlDocument both send every hop through
  // env.OUTBOUND_TRANSPORT, so this one swap puts the whole crawl on the ledger.
  env = { ...env, OUTBOUND_TRANSPORT: meteredTransport(budget, env.OUTBOUND_TRANSPORT) };
  // Four concurrent origins keeps one cron tick from becoming a burst against
  // twenty sites.
  const results = await mapWithConcurrency(NEIGHBORS, 4, async ({ name, url }) =>
    span("around.neighbor", async (s) => {
      s.setAttribute("around.name", name);
      s.setAttribute(
        "around.host",
        (() => {
          try {
            return new URL(url).hostname;
          } catch {
            return undefined;
          }
        })(),
      );
      const t0 = Date.now();
      try {
        // honor robots.txt first. A disallow is a legitimate result (skipped row, no
        // error); an undetermined robots.txt is recorded as an error so a network-wide
        // outage can't overwrite the last-good snapshot with an all-skipped one.
        // Inside the try because the gate RETHROWS a spent budget, and outside it
        // that one neighbor's refusal rejected the other nineteen rows with it.
        const gate = await span("around.robots_gate", () => botRobotsPolicy(url, env));
        if (!gate.ok && gate.kind === "disallow") {
          s.setAttribute("around.outcome", "robots_disallow");
          s.setAttribute("around.robots_rule", gate.rule);
          return { name, url, skipped: "robots", robots: "disallow", robotsRule: gate.rule, elapsedMs: Date.now() - t0 };
        }
        if (!gate.ok && gate.kind === "undetermined") {
          // the reason string ("robots.txt 503", "robots.txt unreachable") is the
          // whole diagnosis and it has been going into a JSON field nobody reads.
          s.setAttribute("around.outcome", "robots_undetermined");
          s.setAttribute("around.reason", gate.reason);
          return { name, url, robots: "undetermined", error: gate.reason + ", not crawled", elapsedMs: Date.now() - t0 };
        }
        // The kernel owns the deadline, stream cap, digest, and normalized signals.
        const crawl = await crawlDocument(url, env);
        s.setAttribute("around.outcome", "crawled");
        s.setAttribute("http.response.status_code", crawl.status);
        s.setAttribute("around.bytes_read", crawl.bytesRead);
        s.setAttribute("around.truncated", crawl.truncated);
        return {
          name,
          url,
          finalUrl: crawl.finalUrl,
          status: crawl.status,
          title: crawl.title,
          description: crawl.description,
          ogImage: extractMeta(crawl.text, "og:image") || "",
          server: crawl.server,
          lastModified: crawl.lastModified,
          contentType: crawl.contentType,
          bodyHash: crawl.bodyHash,
          bytesRead: crawl.bytesRead,
          truncated: crawl.truncated,
          robots: "allow",
          elapsedMs: crawl.elapsedMs,
        };
      } catch (e) {
        // The ledger is spent: a fact about this run, so the row says so rather
        // than blaming the neighbor. Still an error row, so a run the budget cut
        // short everywhere cannot overwrite the last-good snapshot.
        if (budget.fault(e) === "cap") {
          s.setAttribute("around.outcome", "budget_spent");
          // An error line, because it opens a GitHub issue (docs/MAINTENANCE.md,
          // "Route Workers Issues to GitHub") and the row alone went unread for 23
          // nights. It names no fund: a different one is cut each night, and each
          // new text could open an issue of its own.
          console.error("around: the crawl ran out of requests before its last neighbor; look for NEIGHBORS that redirect");
          return { name, url, error: "subrequest budget spent, not crawled", elapsedMs: Date.now() - t0 };
        }
        // Redirect destinations have their own robots policy too.
        if (e instanceof BotPolicyError) {
          const policy = e.policy;
          s.setAttribute("around.outcome", "robots_" + policy.kind);
          return policy.kind === "disallow"
            ? { name, url, skipped: "robots", robots: "disallow", robotsRule: policy.rule, elapsedMs: Date.now() - t0 }
            : { name, url, robots: "undetermined", error: e.message, elapsedMs: Date.now() - t0 };
        }
        s.setAttribute("around.outcome", "error");
        s.setAttribute("around.error", String(e?.message || e));
        return { name, url, robots: "allow", error: String(e?.message || e), elapsedMs: Date.now() - t0 };
      }
    }),
  );
  // sort fastest → slowest; errors (no latency or huge values) fall to the
  // bottom so the table reads as a leaderboard.
  results.sort((a, b) => {
    const an = a.error || a.skipped ? Infinity : (a.elapsedMs ?? Infinity);
    const bn = b.error || b.skipped ? Infinity : (b.elapsedMs ?? Infinity);
    return an - bn;
  });
  sCrawl.setAttribute("around.crawled", results.filter((r) => !r.error && !r.skipped).length);
  sCrawl.setAttribute("around.skipped", results.filter((r) => r.skipped).length);
  sCrawl.setAttribute("around.errored", results.filter((r) => r.error).length);
  recordBudget(sCrawl, budget);
  return {
    crawledBy: BOT_UA,
    crawledAt: new Date().toISOString(),
    signedWith: SIG_AGENT,
    count: results.length,
    results,
  };
}

// ── /around: a built shell and one island ───────────────────────────
// Since 2026-09-25 build.ts step 5b bakes renderAroundPage() once, so the lede,
// the footer and 3 KB of CSS ship as a q11 twin with a dcz delta and an ETag.
// The crawl's half (when it ran, and the twenty rows) is the island, fetched
// from SNAPSHOT_URL. The snapshot changes once a day and is the same for every
// visitor, so the island is edge-cached behind cachedRender.
export const SNAPSHOT_URL = AROUND_SNAPSHOT_URL;

// The placeholder model: one row per neighbour, none of them named. The live
// crawl always reports exactly NEIGHBORS.length rows, so the swap adds none,
// and nothing in the placeholder is a claim about any firm.
const PENDING_REPORT = { crawledAt: null, results: NEIGHBORS.map(() => null) };

const SNAPSHOT_CACHE = "public, max-age=60, s-maxage=300";

/** The island: the crawl's meta line and its rows, or the not-built-yet panel. */
export function renderAroundSnapshot(read) {
  // failure honesty: no snapshot keeps the placeholder's unnamed rows and says
  // so in the crawl line, never a fabricated row. Only ever visible before the
  // first cron run (or after an owner bust that failed to rebuild). Keeping the
  // rows is island rule 4 applied to an empty read: the note that replaced them
  // was 122px where the rows are 1,197px at 390px, and the swap pulled the
  // footer up into view, layout shift 0.068 (gotcha 98, 2026-11-16).
  const empty = !read;
  const pending = empty || isPending(read);
  const report = pending ? PENDING_REPORT : read;
  const dots = "…";
  const lastCrawl = empty ? "none yet, check back tomorrow" : (report.crawledAt ?? dots);

  const rows = report.results
    .map((r) => {
      if (pending) {
        return `
      <tr>
        <td class="firm">${dots}<div class="host">${dots}</div></td>
        <td class="status">${dots}</td>
        <td class="title">${dots}</td>
        <td class="latency">${dots}</td>
        <td class="link"></td>
      </tr>`;
      }
      const skipped = r.skipped === "robots";
      const ok = !r.error && !skipped && r.status >= 200 && r.status < 400;
      const status = r.error
        ? `<span class="bad">error</span>`
        : skipped
          ? `<span class="dim" title="robots.txt disallows AadharshBot on this path">robots</span>`
          : ok
            ? `<span class="ok">${r.status}</span>`
            : `<span class="warn">${r.status}</span>`;
      const titleCol = r.error
        ? esc(r.error)
        : skipped
          ? `<span class=dim>not crawled (${esc(r.robotsRule || "robots.txt")})</span>`
          : esc(r.title) || "<span class=dim>—</span>";
      const desc = r.description ? `<div class="desc">${esc(r.description)}</div>` : "";
      const host = new URL(r.url).host;
      return `
      <tr>
        <td class="firm">${esc(r.name)}<div class="host">${esc(host)}</div></td>
        <td class="status">${status}</td>
        <td class="title">${titleCol}${desc}</td>
        <td class="latency">${r.elapsedMs}ms</td>
        <td class="link"><a href="${esc(r.url)}" target="_blank" rel="noopener" aria-label="${esc(`Open ${r.name}, ${host}, in a new tab`)}">-&gt;</a></td>
      </tr>`;
    })
    .join("");

  return unsafeHtml(`<div class="meta">
      <strong>Last crawl:</strong> ${esc(lastCrawl)} &middot;
      <strong>UA:</strong> <code>${esc(BOT_UA)}</code> &middot;
      <strong>Signature-Agent:</strong> <code>${esc(SIG_AGENT)}</code> &middot;
      <strong>Refreshed:</strong> once a day by cron (your visit triggers nothing)
    </div>
    <div class="scout-scroll"><table class="scout">
      <thead>
        <tr><th>Firm</th><th>Status</th><th>Title / description</th><th>Latency</th><th aria-label="Link">-&gt;</th></tr>
      </thead>
      <tbody>${rows}</tbody>
    </table></div>`);
}

// The owner's force-refresh, which lives on the island now because the page is
// a static file and cannot take a query. A valid ?bust=SECRET re-crawls inside
// bustAround, renders the fragment from that fresh report, and OVERWRITES this
// colo's cached copy, awaited, so the owner's own next load reads the new crawl
// instead of whatever KV's cacheTtl still holds. A crawl with nothing publishable
// renders the last good snapshot, leaves the edge alone, and says so in
// x-around-bust. Anything else is null.
export async function refreshAroundSnapshot(request, env, url = new URL(request.url)) {
  if (!(await isOwnerBust(request, env))) return null;
  const { report, published } = await bustAround(env);
  const fresh = islandResponse(renderAroundSnapshot(report), { "cache-control": report ? SNAPSHOT_CACHE : "public, max-age=60" });
  if (published) {
    try {
      await caches.default.put(edgeKey(url.origin, SNAPSHOT_URL, env), await withWeakEtag(fresh.clone()));
    } catch {
      // A failed edge write keeps the old copy until its TTL; this response is fresh either way.
    }
  }
  // Set after the put, so only the owner's response carries it.
  fresh.headers.set("x-around-bust", published ? "published" : "kept-last-good");
  return fresh;
}

export async function handleAroundSnapshot(request, env, ctx, url = new URL(request.url)) {
  const busted = await refreshAroundSnapshot(request, env, url);
  if (busted) return busted;
  const render = async () => {
    const report = await readAroundReport(request, env);
    return islandResponse(renderAroundSnapshot(report), { "cache-control": report ? SNAPSHOT_CACHE : "public, max-age=60" });
  };
  return cachedRender(request, env, ctx, SNAPSHOT_URL, render);
}

/** The shell build.ts bakes. It takes no arguments, so every build agrees. */
export function renderAroundPage() {
  const { head, mount } = island({
    id: "ar-snapshot",
    url: SNAPSHOT_URL,
    placeholder: renderAroundSnapshot(PENDING),
    fallback: { says: "The crawl arrives", shows: "it", json: "/around/json" },
  });
  return lunaPage({
    title: "aadhar.sh/around",
    path: "aadhar.sh/around",
    route: "/around",
    width: 820,
    description: "Snapshot of venture firm homepages I keep tabs on, crawled once a day by AadharshBot.",
    robots: "noindex",
    head,
    css: `/*min*/
  h1 { font-size: 18pt; }
  .lede { margin: 0 0 14px; color: var(--ink-soft); font-size: var(--text-body); }
  .lede code { font-family: var(--font-mono); background: oklch(96.72% 0 0); border: 1px solid var(--grey-88); padding: 0 3px; font-size: var(--text-ui); }
  /* The table scrolls in its own box. With real rows it is 461px wide, and in
     the window's scroller that dragged the whole page sideways at 390px
     (production, 2026-11-10; gotcha 97). */
  .scout-scroll { overflow-x: auto; }
  table.scout {
    width: 100%; border-collapse: collapse; margin: 8px 0 12px;
    border: 1px solid var(--frame); border-top-color: var(--blue-45); border-left-color: var(--blue-45);
    background: oklch(100.00% 0 0); font-size: var(--text-ui);
  }
  table.scout thead th {
    background: var(--surface-desktop); color: var(--blue-40); font-weight: bold;
    padding: 5px 8px; text-align: left;
    border-bottom: 1px solid var(--frame);
    font-family: var(--font-caption);
  }
  table.scout tbody td { padding: 6px 8px; border-bottom: 1px solid var(--surface-desktop); vertical-align: top; }
  table.scout tbody tr:nth-child(even) td { background: var(--row-alt); }
  table.scout .firm { font-weight: bold; color: var(--blue-40); width: 22%; }
  table.scout .host { font-family: var(--font-mono); color: var(--ink-faint); font-size: var(--text-mono); font-weight: normal; }
  table.scout .status { font-family: var(--font-mono); width: 8%; text-align: center; }
  table.scout .ok   { color: oklch(49.32% 0.1678 142.50); font-weight: bold; }
  table.scout .warn { color: var(--warn); font-weight: bold; }
  table.scout .bad  { color: var(--danger-deep); font-weight: bold; }
  table.scout .title { color: var(--ink); }
  table.scout .desc { color: var(--ink-dim); font-size: var(--text-sm); margin-top: 3px; }
  table.scout .latency { font-family: var(--font-mono); color: var(--ink-soft); width: 9%; text-align: right; }
  table.scout .link { width: 5%; text-align: center; }
  table.scout .link a { color: var(--link); text-decoration: none; font-weight: bold; }
  table.scout .link a:hover { color: var(--link-hover); text-decoration: underline; }
  .meta {
    font-size: var(--text-sm); color: var(--ink-dim);
    border: 1px solid var(--frame); background: oklch(98.81% 0.0263 99.90);
    padding: 6px 10px; margin: 12px 0;
  }
  .meta code { font-family: var(--font-mono); background: oklch(100.00% 0 0); border: 1px solid var(--grey-88); padding: 0 3px; }
  footer { text-align: center; font-size: var(--text-xs); color: var(--ink-quiet); margin-top: 14px; padding-top: 10px; border-top: 1px solid var(--rule); }
  a { color: var(--link); }
  .dim { color: var(--ink-faint); }
  hr { border: 0; border-top: 2px groove var(--rule); margin: 12px 0; height: 0; }
  /* the island's failure note, shown only if the snapshot request failed */
  .ar-fail { display: none; color: var(--ink-faint); font-size: var(--text-xs); margin: 0 0 12px; }
  #ar-snapshot[data-state="failed"] + .ar-fail { display: block; }
`,
    body: html`
    <h1>Around the Neighborhood</h1>
    <p class="lede">
      A peek at what folks in VC are up to. <code>${BOT_UA}</code>, the
      small branded crawler I run from this site, crawls each homepage on a
      schedule and lays the snapshot out as a tiny neighborhood window. I built
      this mostly to play with signed outbound requests per
      <a href="https://datatracker.ietf.org/wg/webbotauth/about/" target="_blank" rel="noopener">Web Bot Auth</a>;
      the shortlist is funds whose work I follow. Receiving sites can
      verify the signatures against
      <a href="/.well-known/http-message-signatures-directory">our JWKS</a>. Each
      request carries two: Ed25519, and a post-quantum ML-DSA-44 second label
      (<a href="/garage/pqc">why</a>).
    </p>
    ${mount}
    <p class="ar-fail">The snapshot didn't load. <a href="${SNAPSHOT_URL}">${SNAPSHOT_URL}</a> has it as plain HTML.</p>
    <hr>
    <p class="dim" style="font-size:var(--text-xs)">
      Also available as JSON: <a href="/around/json">/around/json</a> &middot;
      Change Radar: <a href="/around/changes.json">/around/changes.json</a>.
      Bot methodology and ethics: <a href="/bot">/bot</a>.
    </p>
    <footer>
      &larr; <a href="/">aadhar.sh</a> &middot; crawled by <a href="/bot">${BOT_NAME}</a>
    </footer>
`,
    scripts: islandScript(),
  });
}
