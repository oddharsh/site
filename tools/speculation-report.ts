#!/usr/bin/env node
// speculation-report.ts — which links does the speculation ledger say are worth
// prerendering earlier? (bun run speculation:report)
//
// The shell's Speculation Rules prerender every same-origin link on hover
// ("moderate", tools/photos/shell-data.ts). Chrome holds moderate rules to 2
// prefetches and 2 prerenders at a time (oldest evicted first) and eager rules
// to 50 and 10, so promoting a link to an earlier eagerness is a budget
// decision, and the ledger is the only evidence that says which links get
// NAVIGATED after being speculated rather than merely speculated. This reads
// /ledger/speculation.json from production and prints the table that decision
// needs. It writes nothing: the promotion itself is an edit to SPECULATION in
// shell-data.ts, gated on an origin-side count showing the promoted rule
// actually fetches (gotcha 33).
//
//   bun run speculation:report                # last 30 days, from aadhar.sh
//   bun run speculation:report -- --min 20    # only paths speculated 20+ times

import { asList, asNumber, asRecord, asText } from "../src/worker/lib/parse.ts";
import { REACHED } from "../src/worker/speculation.ts";
import type { Reached, SpeculationRow } from "../src/worker/speculation.ts";

const ORIGIN = process.env.SPECULATION_ORIGIN || "https://aadhar.sh";
const minArg = process.argv.indexOf("--min");
const MIN = minArg === -1 ? 10 : Number(process.argv[minArg + 1] || 10);

type LedgerReport = { ok: boolean; reason?: string; window_days?: number; rows?: SpeculationRow[] };

const res = await fetch(`${ORIGIN}/ledger/speculation.json`, { headers: { accept: "application/json" } });
const report = parseReport(await res.json());

/** /ledger/speculation.json as the Worker's summarizeSpeculation() writes it. */
function parseReport(json: unknown): LedgerReport {
  const raw = asRecord(json);
  const where = `${ORIGIN}/ledger/speculation.json`;
  const count = (v: unknown, at: string) => {
    const n = asNumber(v);
    if (n === null) throw new Error(`${where}: ${at} must be a number, got ${JSON.stringify(v)}`);
    return n;
  };
  const out: LedgerReport = { ok: raw?.ok === true };
  const reason = asText(raw?.reason);
  if (reason !== null) out.reason = reason;
  const days = asNumber(raw?.window_days);
  if (days !== null) out.window_days = days;
  if (raw?.rows === undefined) return out;
  out.rows = asList(raw.rows).map((item, i) => {
    const row = asRecord(item);
    const path = asText(row?.path);
    if (path === null) throw new Error(`${where}: rows[${i}].path must be a non-empty string`);
    const reachedRaw = asRecord(row?.reached);
    const reached: Reached = { complete: 0, interactive: 0, early: 0, prefetch: 0, unrecorded: 0 };
    for (const k of [...REACHED, "unrecorded" as const]) reached[k] = asNumber(reachedRaw?.[k]) ?? 0;
    return {
      path,
      prefetch: count(row?.prefetch, `rows[${i}].prefetch`),
      prerender: count(row?.prerender, `rows[${i}].prerender`),
      activated: count(row?.activated, `rows[${i}].activated`),
      speculated: count(row?.speculated, `rows[${i}].speculated`),
      rate: row?.rate === null ? null : count(row?.rate, `rows[${i}].rate`),
      reached,
    };
  });
  return out;
}
if (!report.ok) {
  console.error(`speculation:report — ${ORIGIN} answered ${res.status}: ${report.reason || "unreadable"}`);
  process.exit(1);
}
// A document is served extensionless and outside /a/. Rows that are neither are
// sub-resources a prerendered page fetched with the same Sec-Purpose, which the
// denominator counted until 2026-09-29 and still holds for the rest of the
// window. No navigation can activate them, so they are hidden rather than rated.
const isDocument = (p: string) => !p.startsWith("/a/") && !/\.[a-z0-9]+$/i.test(p.split("/").pop() || "");
const all = report.rows || [];
const hidden = all.filter((r) => !isDocument(r.path)).length;
const rows = all.filter((r) => isDocument(r.path) && r.speculated >= MIN);
console.log(
  `speculation ledger, last ${report.window_days} days, document paths speculated ${MIN}+ times (${rows.length} of ${all.length}; ${hidden} sub-resource rows hidden)\n`,
);
console.log("path".padEnd(34), "prefetch".padStart(9), "prerender".padStart(10), "activated".padStart(10), "rate".padStart(7));
for (const r of rows) {
  console.log(
    r.path.slice(0, 34).padEnd(34),
    String(r.prefetch).padStart(9),
    String(r.prerender).padStart(10),
    String(r.activated).padStart(10),
    (r.rate === null ? "n/a" : `${(r.rate * 100).toFixed(0)}%`).padStart(7),
  );
}
// The recommendation is deliberately narrow. A high activation rate on a
// moderate rule says the hover already predicts the click; promoting that link
// to "eager" buys the time between the link scrolling into view and the hover,
// and costs one of the eager pool's 10 prerender slots. A LOW rate is the
// louder finding: it is a link the site is rendering for nobody, and the fix
// is an exclusion, which costs nothing.
// THE GRADER CHECK, before any recommendation. Until 2026-09-29 the numerator
// had no working instrument (the header beacon never shipped; see
// src/worker/speculation.ts), so every rate read 0% and the exclusion rule below
// recommended dropping /, /writing and /garage, the most-visited links on the
// site. A window with no activation anywhere is a missing instrument, never a
// finding, so it gets no recommendation at all.
const activations = all.reduce((n, r) => n + r.activated, 0);
if (!activations) {
  console.log(`\nno activations recorded on any of ${all.length} paths in ${report.window_days} days. That is a missing instrument, not a finding:`);
  console.log("nav.js's prerenderingchange beacon started recording on 2026-09-29, and before it the numerator could not move.");
  console.log("No promotion or exclusion follows from this window; re-run once activations appear.");
  process.exit(0);
}
// How far each client-counted speculation got before the click. "early" and
// "interactive" are the clicks an earlier start (a trajectory predictor, say)
// could have helped; a window that is nearly all "complete" says moderate
// already starts in time, and starting sooner would only add misses.
const reached = all.reduce(
  (t, r) => {
    for (const k of [...REACHED, "unrecorded" as const]) t[k] += r.reached[k];
    return t;
  },
  { complete: 0, interactive: 0, early: 0, prefetch: 0, unrecorded: 0 },
);
console.log(
  `\nreached before the click (client beacon): ${Object.entries(reached)
    .map(([k, n]) => `${k} ${n}`)
    .join(", ")}`,
);
const hot = rows.filter((r) => r.rate !== null && r.rate >= 0.5);
const cold = rows.filter((r) => r.rate !== null && r.rate <= 0.05 && r.speculated >= MIN * 3);
console.log(`\ncandidates to promote (rate >= 50%): ${hot.length ? hot.map((r) => r.path).join(", ") : "none"}`);
console.log(`candidates to exclude (rate <= 5% on ${MIN * 3}+ speculations): ${cold.length ? cold.map((r) => r.path).join(", ") : "none"}`);
console.log(
  "\nA promotion is an edit to SPECULATION in tools/photos/shell-data.ts, and it ships only after\nan origin-side count shows the promoted rule reaching the origin. Read gotcha 33 first.",
);
