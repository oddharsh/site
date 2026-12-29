// speculation.ts — did the hand-tuned speculation rules actually pay off?
//
// The shell ships one speculation target (SPECULATION in tools/photos/
// shell-data.ts, which also says when its prefetch twin gets reverted):
// prerender, and for Safari prefetch, almost everything at `eagerness:
// moderate` (roughly "the pointer rested on this link"). The prerender rule was written by REASONING about which link a
// visitor takes next, and the only evidence it helped was that pages felt
// fast when I clicked them, which is not evidence: I wrote the rule, so I
// already know where I am going.
//
// A speculation that never activates is bandwidth spent on the visitor's behalf
// for nothing — a whole document plus subresources, fetched, rendered, and
// dropped. Precision (activated / speculated) is the number worth knowing, and
// it needs BOTH halves:
//
//   DENOMINATOR — every speculative request. Chrome has sent `Sec-Purpose:
//     prefetch` (and `prefetch;prerender`) for years, counter.ts already reads
//     it to avoid counting a speculative load as a visit, and it arrives at this
//     worker on every worker-first route. This half works TODAY.
//
//   NUMERATOR — the activation. The `on-prefetch-activation` response header
//     names an endpoint the browser HEADs when a speculated document is
//     actually used for a navigation.
//
// WHY THE NUMERATOR CANNOT JUST BE COUNTED SERVER-SIDE, measured rather than
// argued (Canary 153, local worker, 2026-07-30). Inject a URL-list prefetch of
// /garage/horizon, then navigate to it. The browser makes two requests:
//
//     GET /garage/horizon  [sec-purpose: prefetch]     <- speculation
//     GET /garage/horizon  [normal navigation]         <- activation
//
// but the WORKER LOG for that run holds exactly one line, the prefetch. The
// activation was served out of the prefetch cache and never crossed the
// network. So the server sees every speculation and is structurally blind to
// every payoff, which is the whole reason the numerator has to come back as a
// beacon instead of a log line.
//
// STATUS, and the reason this ships half-dark on purpose. chromestatus lists
// the beacon as *Proposed* with NO stable milestone, behind an origin trial
// named `PrefetchAndPrerenderActivationBeacon` (desktop_first 151, and
// `origintrial: false` on the record, so the trial may not even be open yet).
// VERIFIED ABSENT in Chrome Canary 153.0.7978.0 on 2026-07-30: a prefetch that
// demonstrably fired and was demonstrably used sent no beacon under any of
// three flag spellings (`--enable-features=PrefetchAndPrerenderActivationBeacon`,
// `--enable-blink-features=` with the same name, and
// `--enable-experimental-web-platform-features` alone). So 151 is a plan rather
// than a shipped state, and the numerator stays at zero until this origin joins
// the trial or the feature reaches stable.
//
// Re-test cheaply: prefetch a URL, navigate to it, and watch for a HEAD to
// /ledger/prefetch. The absence of that HEAD is the whole signal.
//
// THE CLIENT HALF, since 2026-09-29, because the header beacon left the ledger's
// numerator at exactly 0 for 30 days across 83 paths, which read in
// speculation:report as a 0% activation rate rather than as no instrument. The
// shell's rules only PRERENDER, and every Chromium since 108 fires
// `prerenderingchange` when a prerendered document is activated, so nav.js now
// listens on a prerendered page and HEADs this endpoint with `via=client` when
// it happens. That lands as its own kind, `activated-client`, and the readback
// takes the LARGER of the two per path, so the day Chrome ships the header
// beacon the same activation is not counted twice. What the client half cannot
// see is a prefetch-only activation, which no rule here produces.
//
// That asymmetry is deliberate rather than an oversight. Shipping the receiver
// now means the only remaining step is a trial registration, which is a form
// the owner submits rather than code anyone has to write, and the endpoint is
// real on the day it turns on. What this must NOT do is imply a number it does
// not have: /ledger reports the two halves separately and says so.
//
// Everything here is best-effort. A metric must never break a page.

const SPECULATIVE = /prefetch|prerender/i;

// The serving version, as blob3 on both writes. Speculation is the one ledger
// here that a gradual deployment can genuinely move: prerender depends on the
// speculation-rules block in the served document, so a ramp that changes those
// rules changes the activation rate, and a denominator you cannot split by
// version cannot show it. Appended rather than inserted, so the existing blob1
// (kind) and blob2 (path) SQL keeps reading the same columns. "dev" locally,
// where the binding exists but CF_VERSION_METADATA does not.
export function versionBlob(env) {
  return env.CF_VERSION_METADATA?.id?.slice(0, 8) || "dev";
}

// The browser engine, as blob5 on both writes. Safari 27.3 (2026-12-14) speculates
// with prefetch only, so a prefetch rule next to the shell's prerender rule
// would be the only speculation Safari visitors get. Neither automated Safari nor
// Playwright Chrome could measure that locally (2026-12-19), so the production
// ledger has to: without this field a Safari prefetch and a Chrome prefetch land
// in the same row. Engines, not browsers, because the engine decides what a
// ruleset does: every iOS browser is WebKit whatever its UA calls itself, and
// Edge and Opera are Chromium. Rows written before this field read "".
export const ENGINES = ["chromium", "webkit", "gecko", "ladybird", "other"] as const;
export type Engine = (typeof ENGINES)[number];

export function engineOf(userAgent: string): Engine {
  const { browser, os } = parseUA(userAgent);
  if (os === "iOS") return "webkit";
  if (browser === "Chrome" || browser === "Edge" || browser === "Opera") return "chromium";
  if (browser === "Safari") return "webkit";
  if (browser === "Firefox") return "gecko";
  if (browser === "Ladybird") return "ladybird";
  return "other";
}

const engineBlob = (request) => engineOf(request.headers.get("user-agent") || "");

// The endpoint the browser is told to HEAD. Relative per the explainer, with
// the speculated path carried in the query because the beacon is credentialless
// (no cookies, and no Referer worth trusting), so the request itself is the only
// place that can say WHICH page's speculation paid off. Our own pathname, never
// anything the visitor typed.
export function prefetchActivationHeader(pathname) {
  return `/ledger/prefetch?p=${encodeURIComponent(pathname)}`;
}

// DENOMINATOR. Called from the dispatcher next to countCrawlerHit.
export function countSpeculativeLoad(env, request, response, pathname) {
  try {
    if (!env.SPECULATION || response.status >= 400) return;
    const purpose = request.headers.get("sec-purpose") || "";
    if (!SPECULATIVE.test(purpose)) return;
    // Documents only. A prerendered page fetches its own scripts, styles and
    // fragments with the same Sec-Purpose, and those were counted as prerenders
    // of /a/notepad.<hash>.js or /photos/grid.html until 2026-09-29, a
    // denominator no navigation could ever answer. An absent header is kept,
    // since a client that sends Sec-Purpose without Sec-Fetch-Dest is rare and
    // dropping it would hide real speculations.
    const dest = request.headers.get("sec-fetch-dest");
    if (dest && dest !== "document") return;
    // "prerender" is the stronger claim and the more expensive one, so when a
    // header says both (`prefetch;prerender`) it counts as a prerender.
    const kind = /prerender/i.test(purpose) ? "prerender" : "prefetch";
    env.SPECULATION.writeDataPoint({
      // blob3 is the serving version (see the note on versionBlob). blob4 is
      // the activation's reached state, which a speculation has none of, and
      // blob5 is the engine (see engineOf).
      blobs: [kind, pathname.slice(0, 96), versionBlob(env), "", engineBlob(request)],
      doubles: [1],
      indexes: [kind],
    });
  } catch {
    /* best-effort; never break a response over a counter */
  }
}

// NUMERATOR. The browser HEADs this when a speculated document gets used.
export function handlePrefetchActivation(request, env) {
  // GET is accepted alongside HEAD purely so this is curl-able while the
  // origin trial is pending; the browser itself only ever sends HEAD.
  try {
    if (env.SPECULATION) {
      const params = new URL(request.url).searchParams;
      const p = params.get("p") || "(unknown)";
      // nav.js's prerenderingchange listener says so; see THE CLIENT HALF above
      const kind = params.get("via") === "client" ? "activated-client" : "activated";
      // blob4 is how far the speculation got before the click (nav.ts sends
      // it); anything else, the header beacon included, records as "".
      const s = params.get("s") || "";
      const reached = (REACHED as readonly string[]).includes(s) ? s : "";
      env.SPECULATION.writeDataPoint({
        blobs: [kind, p.slice(0, 96), versionBlob(env), reached, engineBlob(request)],
        doubles: [1],
        indexes: [kind],
      });
    }
  } catch {
    /* as above */
  }
  // 204 with no body: the browser wants an acknowledgement, not a document.
  return new Response(null, {
    status: 204,
    headers: { "cache-control": "no-store" },
  });
}

// ── the readback: /ledger/speculation.json ─────────────────────────────────────
// Everything above WRITES the ledger; until 2026-09-02 nothing read it, so the
// one question the ledger exists to answer (which speculated documents get
// navigated to, and which are rendered for nobody) was answerable only from
// the dashboard. This is the same SQL read /ledger.json makes over its own
// dataset, grouped per path and kind, folded into one row per path.
//
// `rate` is activations over speculations. It is NOT a conversion rate in the
// strict sense: an activation beacon fires when a speculated document is used,
// while the denominator counts speculations that reached the origin, and a
// prefetch that later upgraded to a prerender counts twice there. A speculation
// that Workers Cache answers never reaches the counter at all, so a cacheable
// page's rate reads high (gotcha 106). Read it as an ordering, which is what tools/speculation-report.ts does with it. The report
// is also where any promotion to a more eager rule is decided; this route only
// answers.
import { analyticsReadError, analyticsSql, text } from "./ledger.ts";
import type { AnalyticsRow } from "./ledger.ts";
import { jsonResponse } from "./lib/http.ts";
import { compareCodepoints } from "./lib/text.ts";
import { parseUA } from "./whoareyou.ts";

export const SPECULATION_DATASET = "aadhar_speculation";
export const SPECULATION_WINDOW_DAYS = 30;

// How far a client-counted activation's speculation got before the click.
// "complete" and "interactive" are the prerender's readyState at activation;
// "early" means the click beat the prerender's deferred nav.js; "prefetch" is
// a prefetch-served navigation, whose timing nav.ts does not read. Only
// "early" and "interactive" leave room for an earlier start to help.
export const REACHED = ["complete", "interactive", "early", "prefetch"] as const;
export type Reached = Record<(typeof REACHED)[number] | "unrecorded", number>;

export type SpeculationRow = {
  path: string;
  prefetch: number;
  prerender: number;
  activated: number;
  speculated: number;
  rate: number | null;
  reached: Reached;
};

const noneReached = (): Reached => ({ complete: 0, interactive: 0, early: 0, prefetch: 0, unrecorded: 0 });

const HEADER = "activated",
  CLIENT = "activated-client";

// Pure over the SQL rows, so the contract test can pin the arithmetic without a
// token. Unknown kinds are ignored rather than counted as anything.
export function summarizeSpeculation(rows: AnalyticsRow[]): SpeculationRow[] {
  const byPath = new Map<string, SpeculationRow>();
  const sources = new Map<string, { header: number; client: number }>();
  for (const r of rows) {
    const kind = text(r.kind, "");
    if (kind !== "prefetch" && kind !== "prerender" && kind !== HEADER && kind !== CLIENT) continue;
    const path = text(r.path, "(unknown)");
    const n = Math.round(Number(r.n) || 0);
    if (n <= 0) continue;
    const row = byPath.getOrInsertComputed(path, () => ({ path, prefetch: 0, prerender: 0, activated: 0, speculated: 0, rate: null, reached: noneReached() }));
    if (kind === HEADER || kind === CLIENT) {
      const src = sources.getOrInsertComputed(path, () => ({ header: 0, client: 0 }));
      src[kind === HEADER ? "header" : "client"] += n;
      if (kind === CLIENT) {
        const state = text(r.state, "");
        row.reached[REACHED.find((reached) => reached === state) ?? "unrecorded"] += n;
      }
    } else row[kind] += n;
  }
  const out = [...byPath.values()];
  for (const row of out) {
    // Both beacons can report one activation, so the larger is the count and
    // the sum would double it.
    const src = sources.get(row.path);
    row.activated = src ? Math.max(src.header, src.client) : 0;
    row.speculated = row.prefetch + row.prerender;
    row.rate = row.speculated ? Math.min(1, row.activated / row.speculated) : null;
  }
  return out.sort((a, b) => b.speculated - a.speculated || compareCodepoints(a.path, b.path));
}

export type EngineTotals = Pick<SpeculationRow, "prefetch" | "prerender" | "speculated" | "activated"> & { engine: Engine | "unrecorded" };

// The same arithmetic per engine, summed over paths, so a Safari prefetch rule
// reads as its own speculated and activated counts. "unrecorded" holds rows
// written before blob5 existed, and any value this build does not know.
export function summarizeEngines(rows: AnalyticsRow[]): EngineTotals[] {
  const byEngine = new Map<EngineTotals["engine"], AnalyticsRow[]>();
  for (const r of rows) {
    const engine = ENGINES.find((known) => known === text(r.engine, "")) ?? "unrecorded";
    byEngine.getOrInsertComputed(engine, () => []).push(r);
  }
  const out: EngineTotals[] = [];
  for (const [engine, group] of byEngine) {
    const totals: EngineTotals = { engine, prefetch: 0, prerender: 0, speculated: 0, activated: 0 };
    for (const row of summarizeSpeculation(group)) {
      totals.prefetch += row.prefetch;
      totals.prerender += row.prerender;
      totals.speculated += row.speculated;
      totals.activated += row.activated;
    }
    out.push(totals);
  }
  return out.sort((a, b) => b.speculated - a.speculated || compareCodepoints(a.engine, b.engine));
}

export async function handleSpeculationJson(request, env) {
  const read = await analyticsSql(
    env,
    SPECULATION_DATASET,
    (from, sum) =>
      `SELECT blob1 AS kind, blob2 AS path, blob4 AS state, blob5 AS engine, ${sum("double1")} AS n ` +
      `FROM ${from} WHERE timestamp > NOW() - INTERVAL '${SPECULATION_WINDOW_DAYS}' DAY AND blob1 IN ('prefetch','prerender','activated','activated-client') ` +
      `GROUP BY kind, path, state, engine`,
  );
  if (!read.ok) {
    const { status, error, code } = analyticsReadError(read.reason);
    return jsonResponse({ ok: false, error, code, reason: read.reason, binding_fallback: read.binding_fallback, window_days: SPECULATION_WINDOW_DAYS }, status);
  }
  const rows = summarizeSpeculation(read.data);
  const engines = summarizeEngines(read.data);
  return jsonResponse(
    {
      ok: true,
      via: read.via,
      binding_fallback: read.binding_fallback,
      window_days: SPECULATION_WINDOW_DAYS,
      dataset: SPECULATION_DATASET,
      note: "speculations are Sec-Purpose prefetch/prerender DOCUMENT requests that reached the origin (sub-resources excluded since 2026-09-29); activations are the larger of the on-prefetch-activation beacon and nav.js's prerenderingchange beacon (recorded since 2026-09-29; before that the numerator had no working instrument); rate orders paths and is not a strict conversion rate, and on a page Workers Cache serves it reads high, since a cache hit never reaches the counter; reached splits client activations by how far the speculation got before the click (recorded since 2026-11-13, earlier ones read unrecorded); engines splits the same totals by browser engine from the User-Agent, with every iOS browser counted as webkit (recorded since 2026-12-19, earlier rows read unrecorded)",
      engines,
      rows,
    },
    200,
    { "cache-control": "public, max-age=300, s-maxage=300" },
  );
}
