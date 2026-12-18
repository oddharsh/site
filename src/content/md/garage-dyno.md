# Dyno

Whenever `main` has commits in the last 25 hours, a nightly GitHub Action
records what this site weighs in compressed bytes (skipping quiet nights). It
tracks the Worker bundle, shared client assets, and HTML documents.
`/garage/dyno` plots that series on a time-scaled axis so gradual growth shows
up as a slope.

**This Markdown twin describes the chart because the Worker draws it from live
data at request time.** The HTML shell is built once per deploy, and the chart
and recent pulls load afterward from `/garage/dyno/pulls.html`, an HTML fragment
rendered from the series.

For automated readers, `/garage/dyno.json` serves `{ generated, source, count, points }`,
with `points` ordered oldest first:

- Every row includes `ts` (date), `sha` (measured commit), and `worker_gzip`
  (Worker bundle in gzip bytes, matching wrangler's output).
- Nightly rows add `worker_modules`, `assets_br` (summed brotli bytes for shared
  client assets), and `assets` (per-file brotli bytes).
- Nightly rows also record document totals in `pages_br` and `pages_n` (summed
  brotli bytes and page count).
- Dictionary metrics include `dcz_n` and `dcz_b` (count and combined bytes of
  shared-dictionary deltas), plus `dict_br` (brotli bytes of the page-family
  dictionary, or `null` before it existed).
- The earliest rows come from hand notes: they record only the Worker size and
  carry `source` and `note` fields.

## Per-PR diffs and nightly trends

Every pull request that touches served code gets a comment with a wire-size diff
against its merge base. The comment shows the single-PR step and doesn't block
merges. Because the PR check compares 1 diff at a time, slow growth still adds
up across commits.

On this site, the Worker bundle exceeded its 129.23 KiB baseline for 5 weeks
(2026-06-30 to 2026-08-04) while CI printed green, because that check only warns
against a hand-typed constant. A nightly series compares each recorded row with
the previous one, so an upward slope shows up even if nobody re-baselines.

## Where the rows are stored

On nights with commits in the last 25 hours, the job appends 1 JSON line to
`perf-history`, a machine-owned orphan branch in this repository. Repository
rulesets block workflow pushes to `main` and `production` with 0 bypass actors,
and CI's Cloudflare token is read-only with no Edit scope for D1. Pushing to a
branch outside both rulesets lets the workflow record data using only its GitHub
token without weakening either rule.

The Worker only reads `perf-history`. It caches the file for six hours and keeps
the last valid copy if a read fails.

`/perf` and `/perf.json` are older names for `/garage/dyno` and
`/garage/dyno.json` and redirect to them.
