// lens-pipeline.ts: the one request pipeline every lens door runs through.
//
// Every lens door runs the same steps: validate the target, check a
// precondition, read the KV cache, charge a per-IP budget and then the shared
// browser one, run, write the cache back. Hand-copied per door, those steps
// drifted: /lens/fetch?mode=cloudflare charged its budget BEFORE reading its
// cache, five routes read KV with no guard (a throw there is Cloudflare's HTML
// 1101 page, which the client then JSON.parses), the cache-hit flag was spelled
// three ways, and nine 429 messages quoted numbers nothing checked.
//
// `defineLens(spec)` owns all of that. A spec says WHAT differs per lens:
// its budget, whether it spends Browser Run, its cache key and TTL, and its own
// `run`. The pipeline owns the ORDER, and the order is not configurable:
//
//   validate → args → browser precondition → cache read → own budget →
//   browserAll → run → cache write
//
// A cache hit returns before any budget is consulted, because the budgets exist
// to ration the work a hit does not do. The cache is fullest exactly when
// demand is highest, so charging a hit refuses readers hardest at the moment
// the Worker is already holding their answer (measured 2026-08-15, /lens/shot).
//
// The result is an OUTCOME, never a Response, because the callers answer in
// different shapes: a JSON route, a PNG, an 80-column terminal frame, an MCP
// tool result, and the SSR shell's status/payload pair. Each shape is an
// encoder over the same outcome (`lensJson` and `lensPng` here, `refusalFrame`
// in terminal.ts, `lensToolResult` in lib/tools.ts), which is where the callers
// really differ and the only seam this module needed.
//
// What it deliberately does NOT wrap: KV and the rate limiter. Both are
// already reachable through `env` and both already have fakes in the contract
// suite, so a port in front of either would be a second name for the same
// thing. The guarded read lives HERE rather than in an adapter, so a fake KV
// that throws or returns garbage exercises the guard itself.
import { sha256Hex, validateLensTarget } from "./lib/public-fetch.ts";
import { overBudget, rateLimitedHeaders, rateLimitPolicy } from "./lib/ratelimit.ts";
import type { NamedBudget } from "./lib/ratelimit.ts";
import { jsonResponse } from "./lib/http.ts";
import { noteFailure } from "./lib/failure-note.ts";
import { span } from "./lib/trace.ts";
import { asRecord, asText, isCallable } from "./lib/parse.ts";
import { hasRenderEngine } from "./lens-render.ts";
import type { Span } from "./lib/span-vocabulary.ts";

type LensBudgetDecl = NamedBudget & {
  // What the 429 calls the thing being rationed, plural: "Snapshots are…".
  label: string;
  // Why this ceiling is tighter than the ones beside it, said to the reader.
  why?: string;
  // Which other doors bill the same bucket, so a refusal at one door explains
  // why the other one also says no.
  shares?: string;
};

// Browser Run's free plan is account-wide (BROWSER_FREE_PLAN in lens.ts, with
// its 2026-08-06 measurement). The per-IP ceilings below were first written
// against no such limit. `shot`
// alone allowed 8/min to a SINGLE visitor, so one person could spend the whole
// account's minute and the next visitor got a failure that read like a bug.
//
// Every 429 the lens doors send is DERIVED from this table by budgetMessage().
// src/worker/tests/contract-lens-per-ip-crawl-budgets.test.ts fails on a literal "N/min"
// in a lens door, so the ceiling is never typed twice.
export const LENS_BUDGETS = {
  inspect: { name: "inspect", binding: "LENS_RL_INSPECT", max: 30, label: "Lens lookups", shares: "/lens/fetch, /mcp and the terminal tools" },
  shot: { name: "shot", binding: "LENS_RL_SHOT", max: 3, label: "Snapshots" },
  compare: { name: "compare", binding: "LENS_RL_COMPARE", max: 4, label: "Lens comparisons", shares: "/lens/compare and /mcp" },
  browser: { name: "browser", binding: "LENS_RL_BROWSER", max: 3, label: "Browser Run snapshots" },
  wire: { name: "wire", binding: "LENS_RL_WIRE", max: 2, label: "Wire traces" },
  tools: { name: "tools", binding: "LENS_RL_TOOLS", max: 10, label: "Catalogue reads" },
  // Tighter than the catalogue read it sits beside, and deliberately so: a
  // catalogue read costs a foreign server a lookup, and an /ask costs it a
  // retrieval and possibly a model call.
  nlweb: { name: "nlweb", binding: "LENS_RL_NLWEB", max: 4, label: "NLWeb reads", why: "because each one asks somebody else's server a real question" },
  // Ten plain GETs of one URL per run, deduped by Accept string. No browser
  // and no model, so it is cheaper than the tabs above it on OUR side; what it
  // spends is somebody else's bandwidth, ten times over, on one page. Sat
  // between the catalogue read and the /ask question for that reason.
  markdown: {
    name: "markdown",
    binding: "LENS_RL_MARKDOWN",
    max: 4,
    label: "Markdown checks",
    why: "because each one fetches the same page ten times from somebody else's origin",
  },
  // The shared ceiling. Keyed on a CONSTANT rather than the caller's IP, so
  // every browser-consuming route bills against one bucket and no single
  // visitor can spend the account's allowance.
  //
  // Honest about what this is: the Rate Limiting binding counts per COLO, so a
  // fixed key buys per-colo-global, not truly account-wide. Traffic spread over
  // N colos can still total N x max. That is a large improvement over per-IP and
  // is not a guarantee. The guarantee is the 429 handling in each browser run,
  // which treats an upstream refusal as a normal outcome rather than a fault.
  browserAll: { name: "browserAll", binding: "LENS_RL_BROWSER_ALL", max: 4, label: "The shared browser budget", key: "browser-run" },
} as const satisfies Record<string, LensBudgetDecl>;

export type LensBudget = keyof typeof LENS_BUDGETS;
// Each budget's RateLimit-Policy name is its key; this fails to compile if one drifts.
LENS_BUDGETS satisfies { [K in LensBudget]: { name: K } };

// The one place a lens 429 is worded. The shared budget reads differently
// because it is not the reader's own allowance that ran out, and saying "you"
// to somebody who made one request would be wrong.
export function budgetMessage(name: LensBudget): string {
  const b: LensBudgetDecl = LENS_BUDGETS[name];
  if (b.key) return `${b.label} (${b.max}/min across every visitor) is spent for this minute. Try again shortly.`;
  const why = b.why ? `, ${b.why}` : "";
  const shares = b.shares ? `, shared with ${b.shares}` : "";
  return `${b.label} are rate-limited to ${b.max}/min${why}${shares}. Hang on a moment.`;
}

export { sha256Hex as lensSha256Hex };

export function lensPngHeaders(cached: boolean) {
  return { "content-type": "image/png", "cache-control": "public, max-age=3600", "x-robots-tag": "noindex", "x-lens-cache": cached ? "hit" : "miss" };
}

const NO_ENGINE = "Browser Run is not configured on this deployment.";

// KV's own ceiling is 25 MB. Applied to every lens, where it used to guard
// /lens/browser alone: KV rejects an oversize value, and because the put runs in
// waitUntil the throw lands where nobody is listening, so the only symptom was a
// page that re-rendered from scratch on every visit.
export const LENS_KV_MAX = 20_000_000;

// The span names a cached lens owns. One name for a hit and a miss, differing
// on `lens.cache`, so a hit rate is a group-by rather than a join.
export type LensSpanName = "lens.shot" | "lens.browser" | "lens.wire" | "lens.tools" | "lens.nlweb" | "lens.markdown";

// What `run` hands back. `ok: false` is a result the lens reached and does not
// want cached (a shut door, an unreadable origin, Browser Run refusing US),
// which is a different thing from the payload's own `ok`: the tools and nlweb
// lenses answer 200 with `ok: false` for a door that is shut, and that answer
// must not sit in KV for an hour.
//
// `outcome` lands on the span as `lens.outcome`. A failure's outcome names its
// HTTP status once, here: a lens that returns `binding_threw` with anything
// but 502 is a compile error. `unreadable` and `shut` answer 200 because the
// payload carries its own `ok: false` and the pane renders it.
export const LENS_FAILURE_STATUS = {
  no_engine: 503,
  binding_threw: 502,
  browser_budget_spent: 429,
  not_an_image: 502,
  upstream_not_ok: 502,
  invalid_json: 502,
  session_threw: 502,
  session_failed: 502,
  unreadable: 200,
  shut: 200,
} as const satisfies Record<string, number>;
export type LensFailure = keyof typeof LENS_FAILURE_STATUS;
/** A success the span should tell apart from a plain `ok`. */
export type LensSuccess = "read" | "markdown" | "html-only";

export type LensRan<V> =
  | { ok: true; value: V; store?: unknown; outcome?: LensSuccess }
  | { [F in LensFailure]: { ok: false; status: (typeof LENS_FAILURE_STATUS)[F]; payload: Record<string, unknown>; outcome: F } }[LensFailure];

export type LensOutcome<V> =
  | { kind: "ok"; value: V; fromCache?: boolean; budgets?: LensBudget[] }
  | { kind: "failed"; status: number; payload: Record<string, unknown>; reason: LensFailure | "threw" }
  | {
      kind: "refused";
      status: 400 | 429 | 503;
      reason: "bad_target" | "unavailable" | "over_budget";
      error: string;
      budget?: LensBudget;
      extra?: Record<string, unknown>;
    };

// A 400 a spec's `args` step can raise after the target is valid (an unknown
// recipe id). A class rather than a shape, so a legitimate args value can never
// be mistaken for one.
export class LensArgsRefusal {
  readonly error: string;
  readonly extra?: Record<string, unknown>;
  constructor(error: string, extra?: Record<string, unknown>) {
    this.error = error;
    this.extra = extra;
  }
}

export interface LensRunContext<T, A> {
  target: T;
  args: A;
  env: any;
  request: Request;
  ctx: any;
  span: Span<LensSpanName>;
}

export interface LensCacheSpec<T, A> {
  // Kept literal and greppable in KV; defineLens refuses a duplicate.
  prefix: `lens:${string}:`;
  ttl: number;
  // The string that is hashed into the key. Defaults to the (first) target
  // URL. Every input that changes the answer belongs here: keying nlweb on the
  // origin alone would serve one visitor's answer to another's question.
  key?: (target: T, args: A) => string;
  // Appended after the hash, unhashed, so a recipe run sits beside the plain
  // key it extends instead of replacing every key in one deploy.
  suffix?: (args: A) => string | null | undefined;
  // Whether a stored or about-to-be-stored entry may serve a hit. Checked on
  // read AND on write, so a failure shaped like a success cannot be cached.
  usable?: (entry: any) => boolean;
}

export interface LensSpec<In, T extends string | Record<string, string>, A, V> {
  span?: LensSpanName;
  budget: LensBudget;
  // Spends Browser Run. "render" is a Quick Action (either door counts),
  // "cdp" is a DevTools session on the binding. Either one adds the 503
  // precondition AND the shared browserAll budget, after the route's own.
  browser?: "render" | "cdp";
  // "png" stores raw bytes and answers an image; the default is JSON.
  body?: "json" | "png";
  targets: (input: In) => T;
  args?: (input: In, target: T) => A | LensArgsRefusal;
  cache?: LensCacheSpec<T, A>;
  run: (c: LensRunContext<T, A>) => Promise<LensRan<V>>;
  // How an unexpected throw from `run` reads. Defaults to a 502 that names it.
  onThrow?: (error: unknown) => { status: number; payload: Record<string, unknown> };
}

export interface Lens<In, V> {
  run(input: In, request: Request, env: any, ctx?: any): Promise<LensOutcome<V>>;
  // The JSON or PNG route, reading its input from the query string.
  handle(request: Request, env: any, ctx?: any, url?: URL): Promise<Response>;
}

const PREFIXES = new Set<string>();

const INERT_SPAN: Span<LensSpanName> = Object.freeze({ setAttribute() {}, end() {}, isTraced: false });

function withSpan<R>(name: LensSpanName | undefined, fn: (s: Span<LensSpanName>) => R): R {
  return name ? span(name, fn) : fn(INERT_SPAN);
}

function hostOf(url: string): string | undefined {
  try {
    return new URL(url).hostname;
  } catch {
    return undefined;
  }
}

function refused<V>(
  status: 400 | 429 | 503,
  reason: "bad_target" | "unavailable" | "over_budget",
  error: string,
  extra?: { budget?: LensBudget; extra?: Record<string, unknown> },
): LensOutcome<V> {
  return { kind: "refused", status, reason, error, ...extra };
}

function defaultUsable(body: "json" | "png") {
  return body === "png" ? (entry) => entry instanceof ArrayBuffer && entry.byteLength > 0 : (entry) => asRecord(entry) !== null && entry.ok !== false;
}

function browserReady(kind: "render" | "cdp", env): boolean {
  return kind === "render" ? hasRenderEngine(env) : !!(env && env.BROWSER && isCallable(env.BROWSER.fetch));
}

export function lensErrorText(e: unknown): string {
  return asText(asRecord(e)?.message) ?? String(e);
}

export function defineLens<In, T extends string | Record<string, string>, A = undefined, V = any>(spec: LensSpec<In, T, A, V>): Lens<In, V> {
  if (!(spec.budget in LENS_BUDGETS) || spec.budget === "browserAll") {
    throw new Error(`defineLens: ${String(spec.budget)} is not a per-route budget`);
  }
  if (spec.cache) {
    if (PREFIXES.has(spec.cache.prefix)) throw new Error(`defineLens: cache prefix ${spec.cache.prefix} is declared twice`);
    PREFIXES.add(spec.cache.prefix);
  }
  const body = spec.body || "json";
  const usable = spec.cache?.usable || defaultUsable(body);

  const ttl = spec.cache?.ttl;

  async function run(input: In, request: Request, env: any, ctx?: any): Promise<LensOutcome<V>> {
    // 1. Validate every target through the shared SSRF guard. A pair reports
    //    the label that failed, left before right.
    const raw = spec.targets(input);
    let target: T;
    let first: string;
    const pair = asRecord(raw);
    if (!pair) {
      const v = validateLensTarget(raw || "");
      if (!v.ok) return refused(400, "bad_target", String(v.error));
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- targets() returned a string here (not a record), so T is a string type, and the validated URL stands in for it
      target = v.url as T;
      first = v.url;
    } else {
      const out: Record<string, string> = {};
      for (const [label, value] of Object.entries(pair)) {
        const v = validateLensTarget(asText(value, ""));
        if (!v.ok) return refused(400, "bad_target", `${label}: ${v.error}`);
        out[label] = v.url;
      }
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- targets() returned a record of labels here, and out holds the same labels, each validated
      target = out as T;
      first = Object.values(out)[0] ?? "";
    }

    // 2. Arguments derived after the target is valid. Before the precondition
    //    on purpose, so a typo'd recipe answers the same 400 on a deployment
    //    with no Browser Run as on one with it.
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- A defaults to undefined and a spec with no args() leaves it there; the spec's type pairs them, which this body can't see
    let args = undefined as A;
    if (spec.args) {
      const a = spec.args(input, target);
      if (a instanceof LensArgsRefusal) return refused(400, "bad_target", a.error, { extra: a.extra });
      args = a;
    }

    // 3. The engine has to exist before a cached render is worth serving.
    if (spec.browser && !browserReady(spec.browser, env)) return refused(503, "unavailable", NO_ENGINE);

    // The budgets this door bills, named on every answer it serves as
    // RateLimit-Policy, a cache hit included: the policy is the door's, and
    // what a hit spends (nothing) is the RateLimit field's business, unsent.
    const budgets: LensBudget[] = spec.browser ? [spec.budget, "browserAll"] : [spec.budget];

    // 4. The cache. Any failure to read it is a miss, never the route's failure.
    const host = hostOf(first);
    let key: string | null = null;
    if (spec.cache) {
      key = spec.cache.prefix + (await sha256Hex(spec.cache.key ? spec.cache.key(target, args) : first));
      const suffix = spec.cache.suffix?.(args);
      if (suffix) key += ":" + suffix;
    }
    if (key && env && env.RN_KV) {
      let read: any = null;
      try {
        read = await env.RN_KV.get(key, body === "png" ? "arrayBuffer" : "json");
      } catch {
        read = null; /* a corrupt or unreadable entry is a miss */
      }
      const hit = read;
      if (hit !== null && usable(hit)) {
        return withSpan(spec.span, (s) => {
          s.setAttribute("lens.target_host", host);
          s.setAttribute("lens.cache", "hit");
          if (body === "png") s.setAttribute("lens.png_bytes", hit.byteLength);
          // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- usable() above is the spec's own check that a cache entry is a V; the generic can't carry that proof
          return { kind: "ok", value: hit as V, fromCache: true, budgets };
        });
      }
    }

    // 5. Budgets, own first. The shared ceiling comes second so a single heavy
    //    visitor is turned away by their own budget before spending everyone's.
    if (await overBudget(LENS_BUDGETS[spec.budget], request, env)) {
      return refused(429, "over_budget", budgetMessage(spec.budget), { budget: spec.budget });
    }
    if (spec.browser && (await overBudget(LENS_BUDGETS.browserAll, request, env))) {
      return refused(429, "over_budget", budgetMessage("browserAll"), { budget: "browserAll" });
    }

    // 6. The work, then the write.
    return withSpan(spec.span, async (s) => {
      s.setAttribute("lens.target_host", host);
      if (spec.cache) s.setAttribute("lens.cache", "miss");
      let ran: LensRan<V>;
      try {
        ran = await spec.run({ target, args, env, request, ctx, span: s });
      } catch (e) {
        s.setAttribute("lens.outcome", "threw");
        s.setAttribute("lens.error", lensErrorText(e));
        const t = spec.onThrow ? spec.onThrow(e) : { status: 502, payload: { ok: false, error: "The lens failed: " + lensErrorText(e) } };
        return { kind: "failed", status: t.status, payload: t.payload, reason: "threw" };
      }
      if (!ran.ok) {
        s.setAttribute("lens.outcome", ran.outcome);
        return { kind: "failed", status: ran.status, payload: ran.payload, reason: ran.outcome };
      }
      s.setAttribute("lens.outcome", ran.outcome || "ok");
      if (key && env && env.RN_KV) {
        const stored = ran.store === undefined ? ran.value : ran.store;
        if (usable(stored)) {
          const bytes = body === "png" ? stored : JSON.stringify(stored);
          const size = bytes instanceof ArrayBuffer || ArrayBuffer.isView(bytes) ? bytes.byteLength : asText(bytes, "").length;
          if (size > LENS_KV_MAX) {
            s.setAttribute("lens.cache_skipped", size);
          } else {
            // A cache write is never worth failing the read for. The IIFE calls
            // put synchronously, so a fake KV still sees it before this returns.
            const write = (async () => env.RN_KV.put(key, bytes, { expirationTtl: ttl }))().catch(() => {});
            if (ctx && isCallable(ctx.waitUntil)) ctx.waitUntil(write);
            else await write;
          }
        }
      }
      return { kind: "ok", value: ran.value, fromCache: spec.cache ? false : undefined, budgets };
    });
  }

  return {
    run,
    async handle(request, env, ctx?, url = new URL(request.url)) {
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- handle() is the entry for lenses whose input is the query string; In is URLSearchParams for every lens that calls it
      const outcome = await run(url.searchParams as In, request, env, ctx);
      // The outcome code names a 5xx in the dispatcher's log line, so a 502 from
      // here reads `not_an_image` without a trace lookup (lib/failure-note.ts).
      if (outcome.kind !== "ok") noteFailure(request, outcome.reason);
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- a png lens's V is the screenshot's ArrayBuffer, and its default usable() checks exactly that before a hit is served
      return body === "png" ? lensPng(outcome as LensOutcome<ArrayBuffer>) : lensJson(outcome);
    },
  };
}

// A cached lens says where its answer came from on every response, `true` or
// `false`, so a client never has to tell a missing field from a miss. An
// uncached lens never carries the field.
export function lensJson(o: LensOutcome<any>): Response {
  switch (o.kind) {
    case "ok":
      return jsonResponse(
        o.fromCache === undefined ? { ok: true, ...o.value } : { ok: true, ...o.value, fromCache: o.fromCache },
        200,
        policyHeaders(o.budgets),
      );
    case "failed":
      return jsonResponse(o.payload, o.status);
    case "refused":
      return jsonResponse({ ok: false, error: o.error, ...o.extra }, o.status, refusalHeaders(o));
    default: {
      const _exhaustive: never = o;
      return _exhaustive;
    }
  }
}

/** A refusal over our own rate budget says when to come back, and which
 *  policy it hit. A refusal before any budget was billed (400, 503) says
 *  neither. */
function refusalHeaders(o: LensOutcome<any>): Record<string, string> {
  if (o.kind !== "refused" || o.status !== 429 || !o.budget) return {};
  return rateLimitedHeaders(LENS_BUDGETS[o.budget]);
}

/** RateLimit-Policy for a served answer: one List member per budget the door
 *  bills (draft-ietf-httpapi-ratelimit-headers-11, section 3). */
export function policyHeaders(budgets: LensBudget[] | undefined): Record<string, string> {
  if (!budgets || budgets.length === 0) return {};
  return { "ratelimit-policy": budgets.map((b) => rateLimitPolicy(LENS_BUDGETS[b])).join(", ") };
}

// The PNG lens reports its cache state in a header, because the body is an
// image; every refusal or failure is still JSON.
export function lensPng(o: LensOutcome<ArrayBuffer>): Response {
  if (o.kind === "ok") return new Response(o.value, { headers: { ...lensPngHeaders(o.fromCache === true), ...policyHeaders(o.budgets) } });
  return lensJson(o);
}

// The SSR shell and /lens/fetch answer a { status, payload } pair.
export function lensStatusPayload(o: LensOutcome<any>): { status: number; payload: Record<string, unknown>; headers: Record<string, string> } {
  switch (o.kind) {
    case "ok":
      return { status: 200, payload: o.value, headers: policyHeaders(o.budgets) };
    case "failed":
      return { status: o.status, payload: o.payload, headers: {} };
    case "refused":
      return { status: o.status, payload: { ok: false, error: o.error, ...o.extra }, headers: refusalHeaders(o) };
    default: {
      const _exhaustive: never = o;
      return _exhaustive;
    }
  }
}
