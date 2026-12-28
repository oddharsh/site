---
name: observe
description: Read what production aadhar.sh is doing from its signals. Covers the homepage perf probe and field vitals in Analytics Engine, Workers Traces in the dashboard, and the daily observability ingest budget. Use on "is it slow", "read the vitals", "LCP regressed", "read a trace", "why was that /lens scan slow", "did the cron run", "is serendipity syncing", "are we near the log cap".
---

# Observe

Each section below answers one question about production. The Analytics Engine queries go through `bun run cf`, which needs a cf login (`bun run cf auth login`) or `CLOUDFLARE_API_TOKEN` with Account Analytics: Read. Check with `bun run vitals:report` first: if it fails on auth, hand the owner the query instead of guessing at numbers.

## Read the homepage perf probe
The cron in [`src/worker/perf-probe.ts`](../../../src/worker/perf-probe.ts) times the
track and photo-grid fragment handlers in-process. It writes to
`aadhar_perf_probe` using the existing positional schema: `double2` is tracks,
`double5` is the sum of completed handler timings, and `double1`, `double3`,
and `double4` are `-1` because those old homepage spans are no longer measured.
`blob1` is empty; `blob2` identifies the Worker version.

The total can be partial when one handler throws; it is not browser load time
or synchronous CPU time. Both handlers throwing produces no row. Query the
series through the cf CLI (the Worker itself reads through the `ANALYTICS`
binding, which a workstation cannot use):
```bash
bun run cf analytics-engine sql query --body "SELECT timestamp, double1 AS assets, double2 AS tracks, double3 AS alt,
      double4 AS counter, double5 AS total, blob1 AS deadlined, blob2 AS version
      FROM aadhar_perf_probe WHERE timestamp > NOW() - INTERVAL '2' DAY
      ORDER BY timestamp DESC FORMAT JSON"
```
A gap means no datapoint was recorded; it does not identify which stage failed.

## Read the field vitals
Real visitors to `/garage/horizon` post LCP, CLS and INP once per view
([`src/worker/vitals.ts`](../../../src/worker/vitals.ts)): Chromium through
`fetchLater` when the page goes away, everything else through `sendBeacon`
when the tab first hides. A view that loaded in a background tab has no LCP
row. Each metric is
its own row in `aadhar_vitals`: `blob1` is the metric, `blob2` the path, `blob3`
the Worker version, `double1` the value (milliseconds for LCP and INP, unitless
for CLS). A view with no interaction has no INP row. `bun run vitals:report` prints the p75 per page and metric over the last 28
days beside Core Web Vitals' own lines (LCP 2.5 s, INP 200 ms, CLS 0.1) and
exits 1 when a page with at least 20 views is past one; `--versions` splits it
by release and `--days N` moves the window. The query it runs, for when
you want it by hand:
```bash
bun run cf analytics-engine sql query --body "SELECT blob1 AS metric, quantileWeighted(0.75)(double1, _sample_interval) AS p75,
      sum(_sample_interval) AS views
      FROM aadhar_vitals WHERE timestamp > NOW() - INTERVAL '28' DAY
      GROUP BY metric FORMAT JSON"
```
Add `blob3 AS version` to the select and the group to split a regression by
release. LCP and INP come from every current engine (Safari since 26.2,
Firefox since 144 for INP). CLS comes from Chromium only, since neither
Safari nor Firefox ships the Layout Instability API, so the CLS rows undercount
the iOS visitors whose font fallback is the likeliest source of a shift.

## Read a trace (Workers Traces)
Enabled in `cloudflare.config.ts` under `observability.traces`, 100% sampled. Read them
in the dashboard: **Workers & Pages -> aadhar-sh -> Observability -> Traces**.
Every outbound fetch, binding call, and handler invocation is auto-instrumented;
the named spans on top come from `src/worker/lib/trace.ts`, and their names and attributes are declared in `src/worker/lib/span-vocabulary.ts`.

The queries worth knowing:
- **"why was that /lens scan slow"** — open a `route /lens/fetch` trace and read
  `lens.discovery`. Its ~28 child fetches are named by URL, so the straggling
  well-known file identifies itself. Note `lens.inspect.fetch` is what the JSON's
  public `elapsedMs` reports; the parent `lens.inspect` is the honest total.
- **"is a neighbor silently not being crawled"** — `cron.around` -> read
  `around.crawled` / `around.skipped` / `around.errored`, then the
  `around.neighbor` children where `around.outcome != "crawled"`.
- **"is the census still writing 16 rows"** — `census.sweep`, attributes
  `census.written` vs `census.roster`.
- **"did anyone fail to book a coffee"** — `cal.busy` where
  `cal.fail_closed = true` (or `cal.source = "none"`). That is a 503 on `/book`.
- **"did the webmention run finish"** — `webmention.send`, attribute
  `webmention.capped`.
- **"is the serendipity pool still syncing"** — the /serendipity dashboard's
  count line answers first ("Last Luma sync 3h ago: ok, 42 events", or
  **Stale** once the last success is older than two ticks), read from the
  `serendipity_sync_last_attempt` and `serendipity_sync_last_ok` rows in
  `settings`. For detail, the `serendipity.sync` span under `cron.serendipity`
  (fires 00/06/12/18:23 UTC) carries `serendipity.ok`, `serendipity.session`,
  `serendipity.error` and the event, guest and budget counts, and the run's
  summary log line still carries per-contributor `{synced}` or `{error}`. A `Luma 401` there means the stored session finally
  died and the fix is a cookie re-paste at `/serendipity/contribute`; the cron
  plus the Set-Cookie capture in `serendipity/serendipity.ts` (`cookieJar`) exist to make
  that rare, since every sync both keeps the session warm and persists any
  rotated cookie Luma issues back to D1.

**Do not chase a 0ms span.** `home.grid.render` and `lens.inspect.parse` read 0
and always will: Workers spans advance their clock across I/O only, never during
synchronous execution, so they cannot measure CPU. Verified in production on a
752KB page where the parse span read 0 right after emitting 81KB of markdown.
Those two spans are kept for their attributes. When you actually want CPU:
```bash
bun run cf observability tail --worker aadhar-sh | grep -oE '"cpuTimeMs": ?[0-9.]+'
```

The site entrypoint [`src/worker/index.ts`](../../../src/worker/index.ts) injects the
runtime tracer into `src/worker/lib/trace.ts` (cal and serendipity open their
spans through it too), so the helper can also load under Node.

Traces are production-only. `bun run dev` runs bare workerd, which has no
Local Explorer: `/cdn-cgi/local/explorer/...` returns 404 there (checked
2026-12-20). Check a new span's name and attributes on a branch preview
instead.

## Read the observability event budget

From 2026-12-01, Workers Free allows **0.5 GB a day of observability
ingestion** per account, counted in uncompressed bytes across Logs, Traces and
Issues; at the cap ingestion stops until 00:00 UTC. `bun run observe:check`
prints the busiest day of the last 7 as its `ingest budget` row and reads
BROKEN at half the cap (121.6 MB, 24%, on 2026-11-28). Billable Usage on the
dashboard shows the same total. Don't answer a tight number by lowering
`head_sampling_rate`: it thins the rare expensive events at the same rate as
the cheap ones. Cut spans on the surface that emits them.
