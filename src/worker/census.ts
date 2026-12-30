import { lunaPage } from "./lib/chrome.ts";
import { html, unsafeHtml } from "./lib/html.ts";
import { PENDING, isPending, island, islandResponse, islandScript } from "./lib/island.ts";
import { esc, jsonResponse, secretMatches } from "./lib/http.ts";
import { subrequestLimitIn } from "./lib/budget.ts";
import { compareCodepoints } from "./lib/text.ts";
import { lensInspect } from "./lens.ts";
import { span } from "./lib/trace.ts";
import { BotPolicyError } from "./lib/botauth.ts";
import { CENSUS_TABLE_URL } from "./routes.ts";
import { SPARK } from "./lib/tui.ts";

// The roster: 16 sites chosen to span the open → agent-native spectrum a
// VC audience cares about. Agent-native infra, AI labs, publishers
// building walls, an indie hand-built site, and the bare baseline. `label` is the
// storage key + display name; `url` is exactly what gets scanned.
export const CENSUS_ROSTER = [
  { url: "https://aadhar.sh/", label: "aadhar.sh" },
  { url: "https://stripe.com/", label: "stripe.com" },
  { url: "https://www.shopify.com/", label: "shopify.com" },
  { url: "https://vercel.com/", label: "vercel.com" },
  { url: "https://www.cloudflare.com/", label: "cloudflare.com" },
  { url: "https://github.com/", label: "github.com" },
  { url: "https://www.anthropic.com/", label: "anthropic.com" },
  { url: "https://openai.com/", label: "openai.com" },
  { url: "https://www.perplexity.ai/", label: "perplexity.ai" },
  { url: "https://www.nytimes.com/", label: "nytimes.com" },
  { url: "https://www.wsj.com/", label: "wsj.com" },
  { url: "https://www.theverge.com/", label: "theverge.com" },
  { url: "https://www.reddit.com/", label: "reddit.com" },
  { url: "https://daringfireball.net/", label: "daringfireball.net" },
  { url: "https://en.wikipedia.org/wiki/Semantic_Web", label: "wikipedia.org" },
  { url: "https://example.com/", label: "example.com" },
];

async function ensureCensusTable(env) {
  // One row per (host, ymd): a same-day re-run upserts rather than duplicating,
  // so the series is one point per scan day. Kept separate from the deploy-log
  // `checkpoints` table that shares this D1 database.
  await env.RESTORE_DB.exec(
    "CREATE TABLE IF NOT EXISTS lens_census (ts INTEGER, ymd TEXT, host TEXT, url TEXT, tier TEXT, score INTEGER, level INTEGER, doors INTEGER, verdict TEXT, surfaces TEXT, PRIMARY KEY (host, ymd))",
  );
  // The sweep's own record: one row per roster host per census day, saying how
  // far that host got. See CENSUS_RUN_UPSERT for why it exists.
  await env.RESTORE_DB.exec(
    "CREATE TABLE IF NOT EXISTS lens_census_runs (ymd TEXT, host TEXT, ts INTEGER, stage TEXT, outcome TEXT, detail TEXT, PRIMARY KEY (ymd, host))",
  );
}

// WHY THE SWEEP KEEPS A RECORD OF ITSELF. Five Sundays wrote nothing to
// lens_census, and every one of them left no trace a person could read a day
// later. The dispatcher counted its failures on a span, spans live in Workers
// Logs, and Workers Logs keep 3 days on Free, so by the time anyone noticed the
// table had stopped moving the only evidence had expired.
// contract-census-records-every-dispatch has the incident and holds this
// record to it.
//
// So each host gets one row a day in D1, which keeps it as long as the census
// itself. The dispatcher writes stage `dispatch` (dispatched, duplicate,
// dispatch_failed) and the Workflow step overwrites it with stage `scan`
// (written, cap, failed). A row still at `dispatched` hours later names an
// instance that never reported. /lens/census.json publishes the latest day as
// `lastSweep`, so the question "did Sunday's sweep work, and if not where did
// each host stop" is one curl from anywhere, forever.
export const CENSUS_RUN_UPSERT =
  "INSERT INTO lens_census_runs (ymd, host, ts, stage, outcome, detail) VALUES (?,?,?,?,?,?) " +
  "ON CONFLICT(ymd, host) DO UPDATE SET ts=excluded.ts, stage=excluded.stage, outcome=excluded.outcome, detail=excluded.detail";

// The dispatcher's form. It writes AFTER all sixteen creates, and an instance
// can finish its scan before that, so a plain upsert would overwrite `written`
// with `dispatched` and report a finished host as unfinished. The WHERE clause
// lets a dispatch row replace only another dispatch row.
export const CENSUS_RUN_UPSERT_DISPATCH = CENSUS_RUN_UPSERT + " WHERE lens_census_runs.stage = 'dispatch'";

// Every outcome belongs to exactly one stage, so the writers take the stage
// column from here instead of passing it beside the outcome. The D1 schema
// keeps both columns: the dispatch upsert's WHERE reads `stage`.
export const CENSUS_RUN_STAGE = {
  dispatched: "dispatch",
  duplicate: "dispatch",
  dispatch_failed: "dispatch",
  written: "scan",
  refused: "scan",
  cap: "scan",
  failed: "scan",
} as const;
export type CensusRunOutcome = keyof typeof CENSUS_RUN_STAGE;

const isCensusRunOutcome = (o: string): o is CensusRunOutcome => Object.hasOwn(CENSUS_RUN_STAGE, o);

/** Where a host stands after its latest record: scanned, still in flight, or stopped short. */
function censusRunState(outcome: CensusRunOutcome): "done" | "unfinished" | "problem" {
  switch (outcome) {
    case "written":
    // robots.txt said no, and the row says so. It is the site's answer, so
    // nothing is left to retry or report.
    case "refused":
      return "done";
    // Dispatched and never heard from: the instance is still running, still
    // retrying, or died without reaching its catch.
    case "dispatched":
    case "duplicate":
      return "unfinished";
    case "dispatch_failed":
    case "cap":
    case "failed":
      return "problem";
    default: {
      const _exhaustive: never = outcome;
      return _exhaustive;
    }
  }
}

const detailOf = (e) => ((e && e.message) || (e == null ? null : String(e)))?.slice(0, 300) ?? null;

/** Record one host's scan outcome. Never throws: the record must not be the
 *  thing that turns a written row into a retried step, and on the cap path the
 *  write can itself be refused. */
async function recordScan(env, ymd, host, outcome: "cap" | "failed", detail) {
  try {
    await env.RESTORE_DB.prepare(CENSUS_RUN_UPSERT).bind(ymd, host, Date.now(), CENSUS_RUN_STAGE[outcome], outcome, detail).run();
  } catch (_e) {
    /* the span still carries the outcome */
  }
}

function censusMetrics(site, r, ts, ymd) {
  const terms = (r && r.terms) || {};
  const readiness = (r && r.readiness) || {};
  const ag = (r && r.agent) || {};
  const d = (r && r.discovery) || {};
  const doorList = [ag.mcp, ag.nlweb, ag.webmcp, ag.agentCard, ag.openapi, ag.apiCatalog];
  const doors = doorList.filter((x) => x && (x.verdict === "yes" || x.verdict === "likely" || x.verdict === "maybe" || x.present || x.found)).length;
  const surfaces = {
    llms: !!(d.llmsTxt && d.llmsTxt.ok),
    md: !!(ag.mdNegotiation && ag.mdNegotiation.supported),
    mcp: !!(ag.mcp && (ag.mcp.verdict === "yes" || ag.mcp.verdict === "likely")),
    agents: !!(d.agentsMd && d.agentsMd.present),
    jsonld: !!(r && r.structured && (r.structured.jsonld || []).length),
    webBotAuth: !!(d.webBotAuth && d.webBotAuth.ok),
  };
  return {
    ts,
    ymd,
    host: site.label,
    url: site.url,
    tier: (terms.spectrum && terms.spectrum.tier) || "unknown",
    score: readiness.overall == null ? null : readiness.overall,
    level: readiness.level == null ? null : readiness.level,
    doors,
    verdict: (ag.strategy && ag.strategy.verdict) || "unknown",
    surfaces: JSON.stringify(surfaces),
  };
}

// The weekly job, in three pieces below: a per-host scan, a Workflow instance
// that runs exactly one of them, and a dispatcher that creates sixteen.
//
// A counter of rows written against roster size was tried first, and the
// roster still read 3 of 16 for six straight weeks. It could not have shown
// the worse half anyway. Four concurrent scans spent ~128 subrequests against a ceiling of 50, and because every probe in
// lens.ts swallows its own error into `{ ok: false }`, the hosts that DID write
// wrote a refusal as a score. Twelve missing rows is a gap you can see; three
// deflated rows is a time series that looks healthy and is wrong.
//
// So the shape changed rather than the reporting. One host per invocation is
// under the ceiling by construction, censusCapHit refuses to publish a row the
// platform refused to measure, and censusScanOne rethrows instead of counting.
// Traced throughout, because this is a TIME SERIES and the whole claim of
// /lens/census is that it is citable evidence about where the web is going.
/**
 * Did the PLATFORM refuse to look, rather than the site refuse to answer?
 *
 * THE BUG THIS EXISTS FOR, and it is the one /lens must never commit. Every
 * probe in lens.ts catches its own errors and returns `{ ok: false, error }`
 * (lensProbe's last line), which downstream reads as "this door is absent".
 * That is right for a 404 and catastrophically wrong for `Too many
 * subrequests`: the door may be wide open and we never knocked. The census then
 * stored the refusal as a score.
 *
 * Measured on the rows this replaced. Against a live single-host scan of the
 * same three sites through the same code:
 *
 *   host          census stored     one host per invocation
 *   stripe.com    0  / 0 doors      20 / 1 door
 *   shopify.com   0  / 0 doors      20 / 1 door   (three straight weeks at 0)
 *   vercel.com    13 -> 7 / 0       47 / 2 doors, tier `signaled`
 *
 * The only host that ever scored honestly was aadhar.sh, whose probes
 * self-dispatch and so spend no subrequests. Everything that cost budget was
 * published deflated.
 *
 * A GENERIC WALK rather than a list of probe fields, because a list of fields
 * is the thing that rots: the next probe added to originDiscovery is covered by
 * existing.
 *
 * The walk itself lives in lib/budget.ts as `subrequestLimitIn`, since
 * 2026-09-30, because lens.ts needs the same question answered before it
 * writes a discovery blob to cache, and two copies of a walker disagree
 * about depth the day somebody edits one.
 */
export function censusCapHit(result: unknown, maxDepth = 6): boolean {
  return subrequestLimitIn(result, maxDepth);
}

/**
 * Scan ONE roster host and upsert its row. This is the unit of work a Workflow
 * instance performs, and one host is the unit for a measured reason: a cold
 * origin costs 29 subrequests in originDiscovery alone (25 to the origin, 4
 * DNS-over-HTTPS, counted offline against a stubbed fetch), plus the page
 * fetch, the markdown-negotiation probe and this D1 write. Call it ~32 against
 * a ceiling of 50 per invocation on Workers Free. Two hosts do not fit, and the
 * sweep this replaces ran FOUR concurrently.
 *
 * `ts` and `ymd` come from the dispatcher (census-workflow.ts says why).
 */
// One row per host per census day; a same-day re-scan overwrites it.
const CENSUS_ROW_UPSERT =
  "INSERT INTO lens_census (ts, ymd, host, url, tier, score, level, doors, verdict, surfaces) VALUES (?,?,?,?,?,?,?,?,?,?) " +
  "ON CONFLICT(host, ymd) DO UPDATE SET ts=excluded.ts, url=excluded.url, tier=excluded.tier, score=excluded.score, level=excluded.level, doors=excluded.doors, verdict=excluded.verdict, surfaces=excluded.surfaces";

// The tier a robots.txt refusal stores, in place of the spectrum tier a scan
// would have measured. Score, level and doors stay null: nothing was read.
export const REFUSED = "refused";

export async function censusScanOne(env, site, ts, ymd) {
  return span("census.host", async (s) => {
    s.setAttribute("census.host", site.label || site.url);
    try {
      const r = await lensInspect(site.url, env, { skipBotViews: true });

      // Refuse to publish a refused check as a negative result. This is the
      // guard that stays correct even if the budget arithmetic above is wrong
      // one day, which is the point of having it as well as the split.
      if (censusCapHit(r)) {
        s.setAttribute("census.outcome", "cap");
        await recordScan(env, ymd, site.label, "cap", "subrequest cap reached; not published");
        return { ok: false, host: site.label, reason: "subrequest cap reached; not published" };
      }

      const m = censusMetrics(site, r, ts, ymd);
      // One batch, so the row and its record land together and cost one
      // subrequest between them.
      await env.RESTORE_DB.batch([
        env.RESTORE_DB.prepare(CENSUS_ROW_UPSERT).bind(m.ts, m.ymd, m.host, m.url, m.tier, m.score, m.level, m.doors, m.verdict, m.surfaces),
        env.RESTORE_DB.prepare(CENSUS_RUN_UPSERT).bind(ymd, site.label, Date.now(), CENSUS_RUN_STAGE.written, "written", null),
      ]);

      s.setAttribute("census.outcome", "written");
      s.setAttribute("census.tier", m.tier);
      s.setAttribute("census.score", m.score);
      s.setAttribute("census.doors", m.doors);
      return { ok: true, host: site.label, score: m.score, doors: m.doors };
    } catch (e) {
      // A robots.txt Disallow is the site's standing answer to AadharshBot, so
      // it is published as a row and not retried. reddit.com and wsj.com gave
      // it on every sweep from 2026-07-16 to 2026-11-15, three attempts a
      // week, and the page showed 14 of its 16 sites with no word about the 2.
      // Crawl-delay is our choice to skip, not a refusal, so it stays a failure.
      if (e instanceof BotPolicyError && e.policy.kind === "disallow" && e.policy.rule.startsWith("Disallow")) {
        await env.RESTORE_DB.batch([
          env.RESTORE_DB.prepare(CENSUS_ROW_UPSERT).bind(ts, ymd, site.label, site.url, REFUSED, null, null, null, REFUSED, "{}"),
          env.RESTORE_DB.prepare(CENSUS_RUN_UPSERT).bind(ymd, site.label, Date.now(), CENSUS_RUN_STAGE.refused, "refused", detailOf(e)),
        ]);
        s.setAttribute("census.outcome", "refused");
        return { ok: true, host: site.label, refused: e.policy.rule };
      }
      s.setAttribute("census.outcome", "failed");
      s.setAttribute("census.error", (e && e.message) || String(e));
      // Recorded per attempt, so a retry that succeeds overwrites it and one
      // that never does leaves the last error standing in D1.
      await recordScan(env, ymd, site.label, "failed", detailOf(e));
      // RETHROW, so the Workflow step records the failure and retries it. The
      // old code swallowed here, which is how twelve hosts a week disappeared
      // without a single number moving.
      throw e;
    }
  });
}

/** The instance id for one host on one census day. Deterministic on purpose:
 *  Workflows refuse a duplicate id, so a second sweep on the same day is a
 *  no-op per host rather than a second scan, which is exactly the "same-day
 *  passes upsert into one snapshot" rule the old cursor path spelled out. Kept
 *  well inside the 100-character ceiling.
 *
 *  NO DOTS. An instance id must match `^[a-zA-Z0-9_][a-zA-Z0-9-_]*$`, the
 *  pattern miniflare's Workflows binding enforces, and this kept `.` from
 *  #656 until 2026-09-26. Every roster label is a hostname, so the local
 *  binding refuses all sixteen creates with "Workflow instance has invalid
 *  id", which the sweep counts as `failed`. contract-census-duplicate-id-in-workerd
 *  holds it against the real binding.
 *
 *  THE DOT WAS HALF OF IT, and this comment used to say it was the whole. The
 *  first Sunday after #952 (2026-09-27) wrote nothing either, because the
 *  `lens-census-host` Workflow did not exist in the account: `wrangler
 *  workflows list` reports it created 2026-09-28T21:10:36Z, seven seconds after
 *  the first production `wrangler deploy`, with `triggered_on: null` and zero
 *  instances ever. Every create before that met `workflow.not_found`, whatever
 *  the id. census-workflow.ts has the mechanism. */
export function censusInstanceId(ymd, site) {
  return `census-${ymd}-${String(site.label || site.url).replace(/[^a-z0-9-]/gi, "-")}`.slice(0, 100);
}

/** Workflows reject a duplicate instance id. The message is not a documented
 *  contract, so this is deliberately loose and the caller treats a miss as a
 *  real failure rather than silently counting it as a skip. The text the
 *  local binding throws, recorded 2026-09-26 on the wrangler pin 3572193, is
 *  `(instance.already_exists) Workflow instance with id "<id>" already exists`.
 *  Exported for contract-census-duplicate-id-in-workerd, which classifies that
 *  error inside workerd rather than a string typed from memory. */
export function isDuplicateInstance(error) {
  return /already exists|duplicate/i.test((error && error.message) || String(error));
}

// The weekly job. It DISPATCHES and does no scanning: one Workflow instance per
// roster host, each of which scans that host and upserts its row.
//
// WHY AN INSTANCE PER HOST RATHER THAN ONE INSTANCE OF SIXTEEN STEPS.
// Cloudflare's limits page is ambiguous about which of the two owns a
// subrequest budget: the row reads "Maximum number of subrequests per Workflow
// INSTANCE | 50/request", while the prose above it ("Workflows are
// long-running and often make many calls to external services, so they can
// exceed the default subrequest limit") reads as an instance-wide total. If it
// is instance-wide, sixteen steps in one instance hit the exact wall this
// change exists to escape, and the fix is theatre that looks like it works.
//
// An instance per host is correct under BOTH readings, which is why it is the
// shape chosen rather than the tidier one. It costs nothing: Workers Free
// allows 100,000 Workflow executions a day and 100 concurrent instances, and
// this spends 16 a week.
//
// The dispatch is 2 D1 calls (the two CREATEs), 16 creates and 1 batch for the
// record, so the invocation that used to demand ~512 subrequests now spends 19.
export async function cronCensus(env) {
  return span("census.sweep", (s) => cronCensusInner(env, s), { "census.roster": CENSUS_ROSTER.length });
}

async function cronCensusInner(env, sSweep) {
  if (!env.RESTORE_DB) {
    sSweep.setAttribute("census.outcome", "no_binding");
    return { ok: false, error: "no RESTORE_DB binding" };
  }
  if (!env.CENSUS_WORKFLOW) {
    // Loud rather than a silent fallback to an in-line sweep. A fallback here
    // would restore the exact contamination this change removes, on the one
    // surface whose claim is that it never reports a failed check as a negative
    // result.
    sSweep.setAttribute("census.outcome", "no_workflow");
    return { ok: false, error: "no CENSUS_WORKFLOW binding" };
  }
  // Once here rather than once per instance: idempotent either way, but sixteen
  // redundant D1 round trips is sixteen subrequests spent on nothing.
  await span("census.ensure_table", () => ensureCensusTable(env));
  const ts = Date.now();
  const ymd = new Date(ts).toISOString().slice(0, 10);

  let created = 0,
    duplicate = 0,
    failed = 0;
  const record: Array<[string, CensusRunOutcome, string | null]> = [];
  for (const site of CENSUS_ROSTER) {
    try {
      await env.CENSUS_WORKFLOW.create({
        id: censusInstanceId(ymd, site),
        params: { url: site.url, label: site.label, ts, ymd },
      });
      created++;
      record.push([site.label, "dispatched", null]);
    } catch (e) {
      if (isDuplicateInstance(e)) {
        duplicate++;
        record.push([site.label, "duplicate", null]);
        continue;
      }
      failed++;
      sSweep.setAttribute("census.error", (e && e.message) || String(e));
      record.push([site.label, "dispatch_failed", detailOf(e)]);
    }
  }

  // One batch for all sixteen rows, so the invocation spends 2 + 16 + 1
  // subrequests. A refused record costs the record and never the sweep.
  try {
    await env.RESTORE_DB.batch(
      record.map(([host, outcome, detail]) =>
        env.RESTORE_DB.prepare(CENSUS_RUN_UPSERT_DISPATCH).bind(ymd, host, ts, CENSUS_RUN_STAGE[outcome], outcome, detail),
      ),
    );
    sSweep.setAttribute("census.recorded", record.length);
  } catch (e) {
    sSweep.setAttribute("census.record_error", (e && e.message) || String(e));
  }

  sSweep.setAttribute("census.outcome", failed ? "partial" : "dispatched");
  sSweep.setAttribute("census.created", created);
  sSweep.setAttribute("census.duplicate", duplicate);
  sSweep.setAttribute("census.failed", failed);
  sSweep.setAttribute("census.ymd", ymd);
  // No `written` here. This function no longer writes a row, and reporting one
  // would be the same lie by omission the old counter told.
  return { ok: failed === 0, created, duplicate, failed, ymd };
}

// The reads never create a table: these are GETs, and the two CREATEs cost
// medians of 98 ms and 87 ms (production, 6.5 days to 2026-12-26). cronCensus
// creates both, so a table it hasn't made yet reads as no rows. The binding says
// `D1_ERROR: no such table: lens_census: SQLITE_ERROR` (workerd 1.20261217.1);
// \b keeps lens_census from matching lens_census_runs.
function noRowsIfMissing(table) {
  const missing = new RegExp(`no such table: ${table}\\b`);
  return (e) => {
    if (missing.test(String(e?.message || e))) return { results: [] };
    throw e;
  };
}

// Read every stored row, grouped per host into a time series with its first and
// latest snapshot. Small dataset (roster × weeks), so read it all and reduce here.
export async function fetchCensusGrouped(env) {
  if (!env.RESTORE_DB) return null;
  const { results } = await env.RESTORE_DB.prepare("SELECT ts, ymd, host, url, tier, score, level, doors, verdict, surfaces FROM lens_census ORDER BY host, ts")
    .all()
    .catch(noRowsIfMissing("lens_census"));
  const rows = results || [];
  if (!rows.length) return { hosts: [], snapshots: 0, firstYmd: null, lastYmd: null };
  const byHost = new Map();
  let firstYmd = null,
    lastYmd = null;
  const days = new Set();
  for (const row of rows) {
    days.add(row.ymd);
    if (!firstYmd || row.ymd < firstYmd) firstYmd = row.ymd;
    if (!lastYmd || row.ymd > lastYmd) lastYmd = row.ymd;
    byHost.getOrInsertComputed(row.host, () => []).push(row);
  }
  const order = CENSUS_ROSTER.map((s) => s.label);
  const hosts = [...byHost.entries()]
    .map(([host, series]) => {
      series.sort((a, b) => a.ts - b.ts);
      const first = series[0],
        last = series[series.length - 1];
      return {
        host,
        url: last.url,
        first,
        last,
        series,
        // A refused week drew no score, so it draws no mark.
        scoreSeries: series.filter((s) => s.tier !== REFUSED).map((s) => (s.score == null ? 0 : s.score)),
        delta: last.score != null && first.score != null ? last.score - first.score : 0,
      };
    })
    .sort((a, b) => {
      // rank by latest score desc, unknown/null last, ties keep roster order
      const sa = a.last.score == null ? -1 : a.last.score;
      const sb = b.last.score == null ? -1 : b.last.score;
      if (sb !== sa) return sb - sa;
      return order.indexOf(a.host) - order.indexOf(b.host);
    });
  return { hosts, snapshots: days.size, firstYmd, lastYmd };
}

/** The latest census day's record, summarised. Pure, so the contract suite can
 *  hold its shape without a database. `null` when nothing has been recorded,
 *  which is every day before this table existed. */
export function summarizeCensusRuns(rows) {
  if (!rows || !rows.length) return null;
  const ymd = rows.reduce((max, r) => (r.ymd > max ? r.ymd : max), rows[0].ymd);
  const day = rows.filter((r) => r.ymd === ymd).sort((a, b) => compareCodepoints(a.host, b.host));
  const outcomes: Record<string, number> = {};
  for (const r of day) outcomes[r.outcome] = (outcomes[r.outcome] || 0) + 1;
  return {
    ymd,
    roster: CENSUS_ROSTER.length,
    recorded: day.length,
    written: outcomes.written || 0,
    outcomes,
    unfinished: day.filter((r) => isCensusRunOutcome(r.outcome) && censusRunState(r.outcome) === "unfinished").map((r) => r.host),
    problems: day
      .filter((r) => isCensusRunOutcome(r.outcome) && censusRunState(r.outcome) === "problem")
      .map((r) => ({ host: r.host, outcome: r.outcome, detail: r.detail })),
  };
}

export async function fetchCensusLastSweep(env) {
  if (!env.RESTORE_DB) return null;
  const { results } = await env.RESTORE_DB.prepare(
    "SELECT ymd, host, ts, stage, outcome, detail FROM lens_census_runs WHERE ymd = (SELECT MAX(ymd) FROM lens_census_runs)",
  )
    .all()
    .catch(noRowsIfMissing("lens_census_runs"));
  return summarizeCensusRuns(results || []);
}

function sparkline(series) {
  if (!series || !series.length) return "";
  if (series.length === 1) return SPARK[Math.min(7, Math.round((series[0] / 100) * 7))];
  return series.map((v) => SPARK[Math.max(0, Math.min(7, Math.round(((v || 0) / 100) * 7)))]).join("");
}

const TIER_KIND = { open: "ok", signaled: "", enforced: "warn", paid: "warn", [REFUSED]: "warn", unknown: "off" };

// The roster-shaped table both the placeholder and the empty state draw, so the
// swap between them can't change the page's height (island rule 1).
function rosterShell(meta, site, cell) {
  const rows = CENSUS_ROSTER.map(
    (r) =>
      '<tr aria-hidden="true"><td class="cx-site">' +
      site(r) +
      "</td><td>" +
      cell +
      '</td><td class="cx-num">' +
      cell +
      '</td><td class="cx-num">' +
      cell +
      '</td><td class="cx-num">' +
      cell +
      '</td><td class="cx-spark">' +
      cell +
      '</td><td class="cx-surfs">' +
      cell +
      "</td></tr>",
  ).join("");
  return (
    '<div class="cx-meta">' +
    meta +
    "</div>" +
    '<div class="cx-scroll"><table class="cx-table"><thead><tr>' +
    "<th>site</th><th>terms</th><th>readiness</th><th>level</th><th>doors</th><th>score trend</th><th>surfaces published</th>" +
    "</tr></thead><tbody>" +
    rows +
    "</tbody></table></div>"
  );
}

// The shared exhibit renderer: the full per-site trend table. Used by the
// standalone /lens/census page.
export function censusExhibitHtml(grouped) {
  // The placeholder model: one unnamed row per roster host, since the roster is
  // what a sweep reports on. Nothing in it is a claim about any site.
  if (isPending(grouped)) return rosterShell("…", () => "…", "…");
  // No rows yet keeps the placeholder's shape: the same 16 rows, named but
  // blank. A short note here moved the footer on the island swap, and when that
  // landed in the frame the taskbar pins nudged, Chrome scored the pair 0.022
  // (4 of 6 loads at 1280px, 2026-11-15), over browser:check's 0.02.
  if (!grouped || !grouped.hosts.length) {
    return rosterShell(
      '<span class="cx-empty">No snapshots recorded yet. The weekly census writes its first row on the next run.</span>',
      (site) => esc(site.label),
      "—",
    );
  }
  const rows = grouped.hosts
    .map((h) => {
      const last = h.last;
      const tier = last.tier || "unknown";
      const scoreTxt = last.score == null ? "—" : last.score;
      const refused = tier === REFUSED;
      const arrow = refused
        ? ""
        : h.delta > 0
          ? '<span class="cx-up">▲' + h.delta + "</span>"
          : h.delta < 0
            ? '<span class="cx-down">▼' + Math.abs(h.delta) + "</span>"
            : h.series.length > 1
              ? '<span class="cx-flat">•</span>'
              : "";
      // The stored column is JSON of whatever the sweep recorded, so the shape is
      // declared here rather than inferred from an empty initializer.
      let surf: Partial<Record<"llms" | "md" | "mcp" | "agents" | "jsonld" | "webBotAuth", unknown>> = {};
      try {
        surf = JSON.parse(last.surfaces || "{}");
      } catch (_e) {
        // A surfaces column that won't parse renders as no chips.
      }
      const chips = [
        surf.llms ? "llms.txt" : "",
        surf.md ? "markdown" : "",
        surf.mcp ? "MCP" : "",
        surf.agents ? "AGENTS.md" : "",
        surf.jsonld ? "JSON-LD" : "",
        surf.webBotAuth ? "WebBotAuth" : "",
      ]
        .filter(Boolean)
        .map((c) => '<span class="cx-surf">' + esc(c) + "</span>")
        .join("");
      return (
        "<tr>" +
        '<td class="cx-site"><a href="/lens?url=' +
        esc(encodeURIComponent(h.url)) +
        '">' +
        esc(h.host) +
        "</a></td>" +
        '<td><span class="lx-badge ' +
        (TIER_KIND[tier] || "off") +
        '">' +
        esc(tier) +
        "</span></td>" +
        '<td class="cx-num"><b>' +
        esc(scoreTxt) +
        "</b>" +
        (scoreTxt === "—" ? "" : "<span>/100</span>") +
        " " +
        arrow +
        "</td>" +
        '<td class="cx-num">' +
        (last.level == null ? "—" : "L" + last.level) +
        "</td>" +
        '<td class="cx-num">' +
        (last.doors == null ? "—" : last.doors) +
        "</td>" +
        '<td class="cx-spark" title="' +
        esc(h.scoreSeries.join(" → ")) +
        '">' +
        esc(sparkline(h.scoreSeries)) +
        "</td>" +
        '<td class="cx-surfs">' +
        (refused ? '<span class="cx-none">robots.txt refuses AadharshBot</span>' : chips || '<span class="cx-none">none</span>') +
        "</td>" +
        "</tr>"
      );
    })
    .join("");
  const span =
    grouped.firstYmd === grouped.lastYmd
      ? "one snapshot, " + esc(grouped.firstYmd)
      : grouped.snapshots + " snapshots, " + esc(grouped.firstYmd) + " → " + esc(grouped.lastYmd);
  return (
    '<div class="cx-meta">' +
    grouped.hosts.length +
    " sites &middot; " +
    span +
    " &middot; re-scanned weekly, honestly, as AadharshBot</div>" +
    '<div class="cx-scroll"><table class="cx-table"><thead><tr>' +
    "<th>site</th><th>terms</th><th>readiness</th><th>level</th><th>doors</th><th>score trend</th><th>surfaces published</th>" +
    "</tr></thead><tbody>" +
    rows +
    "</tbody></table></div>" +
    '<div class="cx-foot">Readiness is the same transparent rubric the <a href="/lens">Readiness lens</a> runs, minus bot-view sampling. Score trend is one mark per weekly snapshot. A site whose robots.txt refuses AadharshBot is listed as refused and not scanned. Machine-readable twin: <a href="/lens/census.json">/lens/census.json</a>.</div>'
  );
}

export const CENSUS_CSS = `/*min*/
.cx-meta { font-size:var(--text-micro); color:var(--ink-dim); font-style:italic; margin:0 0 8px; }
.cx-scroll { overflow-x:auto; }
.cx-table { width:100%; border-collapse:collapse; font-size:var(--text-xs); min-width:640px; }
.cx-table th { font:var(--text-2xs) var(--font-ui); text-transform:uppercase; letter-spacing:.05em; color:var(--ink-dim); text-align:left; padding:3px 8px 5px 0; border-bottom:2px solid oklch(70% 0.05 250); }
.cx-table td { padding:5px 8px 5px 0; border-bottom:1px solid var(--surface-desktop); vertical-align:middle; }
.cx-site a { font-family:var(--font-mono); color:oklch(40% 0.11 255); text-decoration:none; }
.cx-site a:hover { text-decoration:underline; }
.cx-num { font-family:var(--font-mono); white-space:nowrap; color:oklch(30% 0.04 255); }
.cx-num span { color:var(--ink-faint); font-size:var(--text-3xs); }
.cx-up { color:oklch(45% 0.14 150); margin-left:3px; }
.cx-down { color:oklch(52% 0.19 27); margin-left:3px; }
.cx-flat { color:var(--ink-faint); margin-left:3px; }
.cx-spark { font-family:var(--font-mono); font-size:var(--text-h2); letter-spacing:1px; color:oklch(45% 0.12 255); }
.cx-surfs { line-height:1.7; }
.cx-surf { font-family:var(--font-mono); font-size:var(--text-3xs); color:oklch(35% 0.06 150); background:oklch(95% 0.03 150); border:1px solid oklch(82% 0.05 150); border-radius:3px; padding:0 5px; margin:0 3px 2px 0; display:inline-block; }
.cx-none { color:var(--ink-faint); font-size:var(--text-2xs); }
.cx-foot { margin-top:10px; padding-top:8px; border-top:1px solid var(--slate-88); font-size:var(--text-micro); color:oklch(42% 0.02 255); line-height:1.5; }
.cx-foot a { color:var(--link); }
`;

// GET /lens/census?refresh=<CENSUS_KEY>: the owner-only view that triggers a
// sweep now, so the first snapshot doesn't have to wait for the weekly cron.
// index.ts diverts only a ?refresh request here; the plain page is the built
// shell below.
export async function handleCensus(request, env, ctx, url = new URL(request.url)) {
  const refresh = url.searchParams.get("refresh");
  let banner = html``;
  if (refresh) {
    if (await secretMatches(refresh, env.CENSUS_KEY)) {
      // ONE sweep path: the owner's manual pass and the cron run the same
      // dispatcher. A fetch invocation's waitUntil gets only ~30s past the
      // response, too little for a 16-host in-line sweep, and dispatching costs
      // 19 subrequests and no crawling, so it fits inside the grace with room
      // to spare.
      ctx.waitUntil(cronCensus(env));
      banner = html`<div class="cx-banner ok">Census refresh triggered: one Workflow instance per roster host, 16 in all, each with its own subrequest budget. Reload in a minute or two as they land.</div>`;
    } else {
      banner = html`<div class="cx-banner err">That refresh key did not match. The census only re-scans on the weekly cron or with the owner key.</div>`;
    }
  }
  const grouped = await fetchCensusGrouped(env);
  return censusPage(html`${banner}${censusExhibit(grouped)}`, { cache: "public, max-age=300, s-maxage=900" });
}

// /lens/census is a BUILT document since 2026-09-25: build.ts step 5b bakes
// renderCensusPage() once, so the lede and the CSS ship as a q11 twin with a dcz
// delta and an ETag, and the table arrives from TABLE_URL. The owner's
// ?refresh=KEY view above still renders live and whole, since its banner belongs
// to the request that asked for the sweep (index.ts routes it there).
export const TABLE_URL = CENSUS_TABLE_URL;

// The one place the string-built exhibit becomes markup. censusExhibitHtml
// escapes every value it interpolates with esc(), and the three callers
// above all take it through here rather than wrapping it themselves.
function censusExhibit(grouped) {
  return unsafeHtml(censusExhibitHtml(grouped));
}

export async function handleCensusTable(request, env) {
  const grouped = await fetchCensusGrouped(env);
  return islandResponse(censusExhibit(grouped), { "cache-control": "public, max-age=300, s-maxage=900" });
}

/** The shell build.ts bakes. It takes no arguments, so every build agrees. */
export function renderCensusPage() {
  const { head, mount } = island({
    id: "cx-island",
    url: TABLE_URL,
    placeholder: censusExhibit(PENDING),
    fallback: { says: "The census table arrives", shows: "it", json: "/lens/census.json" },
  });
  return censusPage(html`${mount}<p class="cx-fail">The census didn't load. <a href="${TABLE_URL}">${TABLE_URL}</a> has it as plain HTML.</p>`, {
    head,
    scripts: islandScript(),
  });
}

// One page frame for both renders, so the live refresh view and the baked shell
// cannot drift apart.
function censusPage(exhibit, extra = {}) {
  return lunaPage({
    title: "The census · aadhar.sh",
    path: "The Other Web · census",
    route: "/lens/census",
    width: 900,
    description:
      "A weekly, longitudinal record of how agent-ready 16 representative websites are: spectrum tier, readiness score, and agent doors, tracked over time.",
    robots: "index, follow",
    css:
      CENSUS_CSS +
      `/*min*/
.cx-fail { display:none; font-size:var(--text-micro); color:var(--ink-dim); margin:8px 0 0; }
#cx-island[data-state="failed"] + .cx-fail { display:block; }
.cx-banner { margin:0 0 12px; padding:7px 10px; border-radius:3px; font-size:var(--text-xs); }
.cx-banner.ok { border:1px solid oklch(74% 0.09 150); background:oklch(96% 0.03 150); color:oklch(34% 0.11 150); }
.cx-banner.err { border:1px solid oklch(74% 0.12 40); background:oklch(96% 0.04 60); color:oklch(44% 0.13 45); }
.lx-badge { font-family:var(--font-mono); font-size:var(--text-3xs); color:#fff; background:oklch(52% 0.13 255); border-radius:8px; padding:1px 7px; }
.lx-badge.warn { background:oklch(60% 0.16 50); }
.lx-badge.ok { background:oklch(52% 0.13 150); }
.lx-badge.off { background:var(--grey-60); }
h1 { font-size:var(--text-lg); margin:0 0 2px; }
.cx-lede { margin:0 0 12px; color:var(--ink-soft); font-size:var(--text-ui); line-height:1.5; }
.cx-lede a { color:var(--link); }
footer { text-align:center; font-size:var(--text-xs); color:var(--ink-quiet); margin-top:16px; padding-top:11px; border-top:1px solid var(--rule); }
footer a { color:var(--link); }
`,
    body: html`
    <h1>The census</h1>
    <p class="cx-lede">Every per-URL scan in <a href="/lens">The Other Web</a> is a sample of one. This is the population over time: 16 representative sites, re-scanned weekly, so you can watch the agentic web actually move. Nobody else publishes agent-readiness as a time series for named sites, which is exactly why it is worth keeping.</p>
    ${exhibit}
    <footer>&larr; <a href="/lens">The Other Web</a> &middot; <a href="/">aadhar.sh</a> &middot; fetched by <a href="/bot">AadharshBot</a></footer>
`,
    headers: { "x-robots-tag": "index" },
    ...extra,
  });
}

export async function handleCensusJson(request, env) {
  // A D1 failure used to escape as Cloudflare's HTML 1101 page from a JSON
  // endpoint. It answers in the endpoint's own error shape instead.
  let grouped, lastSweep;
  try {
    // `lastYmd` says when a row last landed, and `lastSweep` says what the
    // latest sweep did, including a sweep that landed nothing. Two reads rather
    // than a batch(), which is one transaction: a failed lastSweep would take
    // the series down with it.
    [grouped, lastSweep] = await Promise.all([fetchCensusGrouped(env), fetchCensusLastSweep(env).catch((e: unknown) => ({ error: detailOf(e) }))]);
  } catch (e) {
    console.error("census.json: storage read failed", e);
    return jsonResponse({ ok: false, error: "census storage read failed", code: "storage_unavailable" }, 503, { "retry-after": "60" });
  }
  if (!grouped) return jsonResponse({ ok: false, error: "census storage is unavailable" }, 503);
  return jsonResponse(
    {
      ok: true,
      roster: CENSUS_ROSTER.length,
      snapshots: grouped.snapshots,
      firstYmd: grouped.firstYmd,
      lastYmd: grouped.lastYmd,
      lastSweep,
      sites: grouped.hosts.map((h) => ({
        host: h.host,
        url: h.url,
        tier: h.last.tier,
        score: h.last.score,
        level: h.last.level,
        doors: h.last.doors,
        verdict: h.last.verdict,
        delta: h.delta,
        surfaces: (() => {
          try {
            return JSON.parse(h.last.surfaces || "{}");
          } catch (_e) {
            return {};
          }
        })(),
        series: h.series.map((s) => ({ ymd: s.ymd, score: s.score, tier: s.tier, doors: s.doors })),
      })),
    },
    200,
    { "cache-control": "public, max-age=300, s-maxage=900" },
  );
}
