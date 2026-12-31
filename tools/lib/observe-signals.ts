// observe-signals.ts — the verdicts behind `bun run observe:check`, which asks
// whether each production observability signal has fired at all in the last N
// days. The reads live in tools/observe-check.ts; this file only judges them,
// so the contract suite can pin every verdict without a network.
//
// It is the read-only half of the observability drill in
// docs/OBSERVABILITY-DRILL.md. "Fired" is a weaker claim than "works": a signal
// that fired last week proves the path was alive then, and a signal with nothing
// to carry (no exception all week) proves nothing either way. The drill is what
// closes that gap; this is what costs nothing to run.
//
// Two kinds of rule:
//   CADENCE. The :07/:37 cron writes one PERF_PROBE row and opens one
//     `cron.home_probe` span every 30 minutes, 48 a day, whether or not anyone
//     visits. Those are the canaries with a known expected count, so a shortfall
//     is BROKEN on its own. The floor is half the expected count: the job is to
//     catch a signal that stopped, and traces are adaptively sampled, so a
//     tighter floor would turn sampling noise into alarms. A canary is also
//     BROKEN when it wrote nothing in its recent window, read as a COUNT over
//     that window. The newest timestamp over the whole window can't be
//     trusted: on 2026-10-30, logs.traces answered 11:07 for the newest
//     `cron.home_probe` span over 7 days, on APPROX_MAX and on ORDER BY
//     LIMIT 1 alike, three reads running, while a 2-hour read listed spans at
//     11:37 through 14:07. Large trace reads are sampled.
//   CHAIN. A link downstream of an exception must have fired if the exception
//     did. Exceptions were thrown but no exception Issue was seen, or Issues
//     were seen but no `workers-issue` GitHub issue was touched: BROKEN.
//     GitHub counts issues UPDATED in the window, because the routine comments
//     on an open issue for a recurrence instead of opening a second one.
//   ROUTE. The Issues automation is configuration, not a signal, but without
//     one nothing past Issues can fire. That was the whole break on
//     2026-10-30: 3 exception Issues in 7 days, one of them 353 occurrences
//     old, and no automation to send any of them. A count is too weak a
//     test, because an automation can exist and still send nowhere: it names
//     a Notifications policy, and the policy names the webhook it delivers
//     to. The route reads FIRED only when an enabled automation's enabled
//     policy delivers to a Claude Code destination naming a routine, and that
//     destination's last delivery didn't fail (gotcha 93).

// `recent` is the count in the canary's freshness window, for the readings
// the cadence and ledger rules judge.
export type Reading = { kind: "read"; count: number; last: string | null; recent?: number } | { kind: "unreadable"; reason: string };

// The Issues route as three Cloudflare lists, in the shapes the API returns:
// `cf o11y issues automations list`, `cf alerting policies list` and
// `cf alerting destinations webhooks list`.
// Read 2026-11-28 from the first dashboard-made route: the automation names its
// policy as `ansPolicyId`, and the Issues dashboard's Claude Code destination
// is a webhook of `type: "claude_code"` whose `url` comes back masked
// ("https://api.anthropic.com/...") with the routine in `configuration`.
export type Automation = { id: string; name?: string; enabled: boolean; ansPolicyId: string };
export type Policy = { id: string; name: string; enabled: boolean; mechanisms: { webhooks?: { id: string }[]; email?: { id: string }[] } };
export type Webhook = {
  id: string;
  name: string;
  url: string;
  type?: string;
  configuration?: { routine_id?: string };
  last_success?: string | null;
  last_failure?: string | null;
};
export type Route = { kind: "read"; automations: Automation[]; policies: Policy[]; webhooks: Webhook[] } | { kind: "unreadable"; reason: string };

// The busiest UTC day's observability ingestion, account-wide, in the bytes
// Cloudflare bills: logs.workersLogs plus logs.traces `SUM(eventSizeBytes)`.
export type Ingest = { kind: "read"; peakBytes: number; peakDay: string } | { kind: "unreadable"; reason: string };

// Workers Free's shared observability allowance from 2026-12-01: 0.5 GB a day
// of uncompressed ingestion across Workers Logs, Traces and Issues, and at the
// cap ingestion STOPS until 00:00 UTC (developers.cloudflare.com/observability/pricing,
// read 2026-11-28). It replaced 200K events a day, above which Cloudflare sampled.
// Decimal GB, the smaller reading of "0.5 GB".
export const FREE_INGEST_BYTES_PER_DAY = 500_000_000;
// BROKEN at half the cap: one doubling of the peak day from data loss. Measured
// 2026-11-28 over 7 days: peak 121.6 MB on 2026-11-25 (57.6 MB logs, 64.1 MB
// spans), 24% of the cap.
const INGEST_BROKEN_SHARE = 0.5;

// What starting the Worker costs its visitors over `days`, which can be shorter
// than the run's window (observe-check.ts says why): the fetches, how many met a cold
// isolate, the median CPU of those starts, and the mean garbage collection
// per fetch (Cloudflare counts GC inside cpuTimeUs, and startup outside it).
export type Starts =
  { kind: "read"; days: number; requests: number; cold: number; medianStartupUs: number; meanGcUs: number } | { kind: "unreadable"; reason: string };

// BROKEN at a median start of 50 ms. Only the startup median is judged, because
// the bundle sets it; traffic sets the cold share and the page mix moves GC, so
// those two are printed to be read. Baseline 2026-12-26 over 7 days: 65,691
// fetches, 18,663 cold (28%), median 39.4 ms, 0.19 ms of GC a fetch. Daily
// medians over the 30 days before ran 31.1 to 41.1 ms, so 50 is clear of a bad day.
const STARTUP_BROKEN_US = 50_000;

// The routine a Claude Code destination fires, or undefined for any other webhook.
const routineOf = (w: Webhook) => (w.type === "claude_code" ? w.configuration?.routine_id : undefined);

export type Readings = {
  days: number;
  invocations: Reading;
  exceptions: Reading;
  logs: Reading;
  issues: Reading;
  route: Route;
  github: Reading;
  spans: Reading;
  perfProbe: Reading;
  botLedger: Reading;
  ingest: Ingest;
  starts: Starts;
};

export type Verdict = "FIRED" | "SILENT" | "BROKEN" | "UNREADABLE";
export type Row = { signal: string; verdict: Verdict; detail: string };

// The cron at :07 and :37 (src/worker/index.ts, job "home_probe").
export const HOME_PROBE_PER_DAY = 48;
// Workers Traces keeps 7 days, so a 30-day window holds 7 days of spans. Read
// 2026-10-30: 380 `cron.home_probe` spans over 30 days, 330 over 7.
const TRACE_RETENTION_DAYS = 7;
// Freshness windows. Two hours is four ticks of the :07/:37 cron. The bot
// ledger has no schedule, but ClaudeBot alone averaged 303 hits a day over the
// 30 days to 2026-10-29 (/ledger.json), so a silent day is an outage.
export const CADENCE_FRESH_HOURS = 2;
export const LEDGER_FRESH_HOURS = 24;

const lastSeen = (r: { last: string | null }) => (r.last === null ? "" : `, last ${r.last}`);
// A reading with no recent count fails closed: nothing proves it is fresh.
const recentCount = (r: { recent?: number }) => r.recent ?? 0;

function cadence(signal: string, r: Reading, expected: number): Row {
  if (r.kind === "unreadable") return { signal, verdict: "UNREADABLE", detail: r.reason };
  const floor = Math.ceil(expected / 2);
  if (r.count < floor) return { signal, verdict: "BROKEN", detail: `${r.count} of ${expected} expected (floor ${floor})` };
  if (recentCount(r) === 0) return { signal, verdict: "BROKEN", detail: `${r.count} rows, but none in the last ${CADENCE_FRESH_HOURS}h: the canary stopped` };
  return { signal, verdict: "FIRED", detail: `${r.count} of ${expected} expected, ${recentCount(r)} in the last ${CADENCE_FRESH_HOURS}h` };
}

// A link that should have fired because `upstream` did.
function chained(signal: string, r: Reading, upstream: { name: string; count: number } | null): Row {
  if (r.kind === "unreadable") return { signal, verdict: "UNREADABLE", detail: r.reason };
  if (r.count > 0) return { signal, verdict: "FIRED", detail: `${r.count}${lastSeen(r)}` };
  if (upstream && upstream.count > 0) return { signal, verdict: "BROKEN", detail: `0, after ${upstream.count} ${upstream.name}` };
  return { signal, verdict: "SILENT", detail: "0, and nothing upstream fired, so this proves nothing either way" };
}

const fired = (r: Reading) => (r.kind === "read" ? r.count : 0);

// Walk automation -> policy -> webhook and name the first link that drops.
function route(r: Route, issues: number): Row {
  const signal = "issues automation";
  if (r.kind === "unreadable") return { signal, verdict: "UNREADABLE", detail: r.reason };
  const broken = (detail: string): Row => ({ signal, verdict: "BROKEN", detail });
  if (r.automations.length === 0)
    return broken(issues > 0 ? `0 configured, so ${issues} exception Issues went nowhere` : "0 configured, so no Issue can reach the routine");
  const enabled = r.automations.filter((a) => a.enabled);
  if (enabled.length === 0) return broken(`${r.automations.length} configured, none enabled`);

  const sends: string[] = [];
  for (const a of enabled) {
    const policy = r.policies.find((p) => p.id === a.ansPolicyId);
    if (!policy) {
      sends.push(`${a.name ?? a.id} names policy ${a.ansPolicyId}, which doesn't exist`);
      continue;
    }
    if (!policy.enabled) {
      sends.push(`${a.name ?? a.id} sends through policy "${policy.name}", which is disabled`);
      continue;
    }
    const hooks = (policy.mechanisms.webhooks ?? []).map((m) => r.webhooks.find((w) => w.id === m.id)).filter((w) => w !== undefined);
    const routine = hooks.find((w) => routineOf(w) !== undefined);
    if (!routine) {
      const to = [...hooks.map((w) => `webhook "${w.name}"`), ...(policy.mechanisms.email ?? []).map(() => "email")];
      sends.push(`${a.name ?? a.id} sends to ${to.length ? to.join(", ") : "nothing"}, not a Claude Code routine`);
      continue;
    }
    // Timestamps are ISO 8601 UTC, so they compare as strings.
    const failure = routine.last_failure ?? "";
    if (failure > (routine.last_success ?? "")) {
      sends.push(`${a.name ?? a.id} reaches webhook "${routine.name}", whose last delivery failed at ${failure}`);
      continue;
    }
    const trigger = routineOf(routine);
    const delivered = routine.last_success ? `, last delivered ${routine.last_success}` : ", nothing delivered yet";
    return { signal, verdict: "FIRED", detail: `${a.name ?? a.id} reaches routine ${trigger}${delivered}` };
  }
  return broken(sends.join("; "));
}

function ingestRow(r: Ingest): Row {
  const signal = "ingest budget";
  if (r.kind === "unreadable") return { signal, verdict: "UNREADABLE", detail: r.reason };
  const share = r.peakBytes / FREE_INGEST_BYTES_PER_DAY;
  const detail = `peak ${(r.peakBytes / 1e6).toFixed(1)} MB on ${r.peakDay}, ${Math.round(share * 100)}% of ${FREE_INGEST_BYTES_PER_DAY / 1e6} MB a day`;
  if (share < INGEST_BROKEN_SHARE) return { signal, verdict: "FIRED", detail };
  return { signal, verdict: "BROKEN", detail: `${detail}; at the cap Workers Free stops ingesting until 00:00 UTC` };
}

function startsRow(r: Starts): Row {
  const signal = "worker starts";
  if (r.kind === "unreadable") return { signal, verdict: "UNREADABLE", detail: r.reason };
  if (r.requests === 0) return { signal, verdict: "SILENT", detail: "0 fetches, so nothing to start for" };
  // Isolates are evicted all day, so a window of fetches with no start is a
  // column that stopped reporting; its median of 0 must not read as a fast start.
  if (r.cold === 0) return { signal, verdict: "BROKEN", detail: `0 cold starts in ${r.requests} fetches: startupCpuTimeUs stopped reporting` };
  const share = Math.round((r.cold / r.requests) * 100);
  const detail = `${share}% of ${r.requests} fetches cold over ${r.days} days, median start ${(r.medianStartupUs / 1000).toFixed(1)} ms CPU (ceiling ${STARTUP_BROKEN_US / 1000}), GC ${(r.meanGcUs / 1000).toFixed(2)} ms a fetch`;
  return { signal, verdict: r.medianStartupUs < STARTUP_BROKEN_US ? "FIRED" : "BROKEN", detail };
}

export function verdicts(r: Readings): Row[] {
  const rows: Row[] = [];
  const { days } = r;

  rows.push(
    r.invocations.kind === "unreadable"
      ? { signal: "invocations", verdict: "UNREADABLE", detail: r.invocations.reason }
      : { signal: "invocations", verdict: r.invocations.count > 0 ? "FIRED" : "BROKEN", detail: `${r.invocations.count}` },
  );

  rows.push(
    r.exceptions.kind === "unreadable"
      ? { signal: "exceptions", verdict: "UNREADABLE", detail: r.exceptions.reason }
      : r.exceptions.count > 0
        ? { signal: "exceptions", verdict: "FIRED", detail: `${r.exceptions.count}${lastSeen(r.exceptions)}` }
        : { signal: "exceptions", verdict: "SILENT", detail: "0 thrown; Issues also records caught errors and 5xx responses" },
  );

  // Workers Logs keeps an invocation log per invocation (invocation_logs is on
  // by default), so a week of invocations with zero log lines is a dead pipe.
  rows.push(chained("workers logs", r.logs, { name: "invocations", count: fired(r.invocations) }));
  rows.push(chained("workers issues", r.issues, { name: "exceptions", count: fired(r.exceptions) }));

  rows.push(route(r.route, fired(r.issues)));

  // Issues is the routine's trigger. When Issues is unreadable, fall back to the
  // exception count, which is the next-best evidence that it had work to send.
  const issuesUpstream = r.issues.kind === "read" ? { name: "exception Issues", count: r.issues.count } : { name: "exceptions", count: fired(r.exceptions) };
  rows.push(chained("github workers-issue", r.github, issuesUpstream));

  rows.push(cadence("span cron.home_probe", r.spans, Math.min(days, TRACE_RETENTION_DAYS) * HOME_PROBE_PER_DAY));
  rows.push(cadence("ae PERF_PROBE", r.perfProbe, days * HOME_PROBE_PER_DAY));

  const ledger = r.botLedger;
  if (ledger.kind === "unreadable") rows.push({ signal: "ae BOT_LEDGER", verdict: "UNREADABLE", detail: ledger.reason });
  else {
    const fresh = `${recentCount(ledger)} in the last ${LEDGER_FRESH_HOURS}h`;
    if (recentCount(ledger) === 0)
      rows.push({ signal: "ae BOT_LEDGER", verdict: "BROKEN", detail: `${ledger.count} rows, ${fresh}; organic traffic writes hundreds a day` });
    else rows.push({ signal: "ae BOT_LEDGER", verdict: "FIRED", detail: `${ledger.count}, ${fresh}` });
  }

  rows.push(ingestRow(r.ingest));
  rows.push(startsRow(r.starts));

  return rows;
}
