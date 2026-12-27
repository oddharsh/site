// cpu-sweep.ts: CPU per request, route by route, on the Worker bundle that
// perf-budget builds.
//
//   node tools/cpu-sweep.ts [--gate] [--markdown] [--routes /a,/b] [--bundle path] [--budget file] [--out file]
//   node tools/cpu-sweep.ts --replay sweep.json [--gate] [--markdown] [--budget file] [--out file]
//
// Workers Free allows 10 ms of CPU per request, and nothing in CI read it. The
// first sweep (2026-10-07, against a 0.22 ms floor) found five routes over 8 ms
// on a cold isolate: /coffee/availability.json 16.0, two photo queries 15.8 and
// 13.8, /agent-ready 12.4 and /finger 10.1. This is that sweep, kept.
//
// THE METHOD. Each sample is a fresh node process, because node runs V8, which is
// workerd's engine, and bun does not. It imports the dry-run bundle with
// cloudflare:workers stubbed, ASSETS read from .build/public and every other
// binding an empty stub, answers one warm-up request so node's own Request and
// Response code isn't charged to the route, then times one request with
// process.cpuUsage(). So every timed request is that route's first in its
// isolate, which is the cold case Workers Free bills. Before any of that it
// warms ICU in a throwaway isolate (tools/lib/warm-icu.ts): ICU's data is per
// process, workerd's processes are shared and already have it, and a cold
// process charged every date-formatting route about 10 ms that production
// doesn't pay. --cold-icu skips the warm-up, as the control. In the timed isolate
// it also warms node's crypto.subtle and body streams (gotcha 107);
// --cold-platform skips that.
//
// One screening sample per route; a route that reads CONFIRM_AT of its ceiling
// or more gets CONFIRMS more and is judged on the median. (Confirming everything
// over 4 ms, nine times each, took the first CI run to 112 s.) The control,
// /robots.txt through the whole dispatcher, gets SAMPLES, and its interquartile
// range is the noise floor: a run whose floor, in reference ms, is over
// FLOOR_MAX_MS is inconclusive, since the runner was too busy to read.
// FLOOR_MAX_MS is about half the tightest gap between a route's usual reading
// and its ceiling, and about twice the widest floor CI has shown (0.45 ms).
//
// CALIBRATION, BY CPU MODEL. GitHub's runners aren't one machine: on 2026-10-09
// this sweep's runs landed on five CPU models, and the same routes read up to
// 1.6x apart raw. On any one model a typical route held within ±6% from run to
// run (the worst ±17%, over 9 runs of an EPYC 7763). So the scale is a factor
// per model, in config/cpu-budget.json's `machines`, measured from
// repeat runs against the AMD EPYC 7763, whose factor is 1: a reported
// millisecond is an EPYC 7763 millisecond. A model with no factor reads raw and
// --gate judges nothing on it, with a warning naming the model so its factor can
// be added (docs/MAINTENANCE.md says how). A timed workload was the scale first
// (#1260) and was dropped: on CI it spread 12 to 29% inside one run, and on a
// laptop it spent about 40% of its CPU on GC and compiler threads where routes
// spend about 20%, so on any one model it moved while the routes held.
//
// A factor is right for a model's usual runner, and one runner can still be
// slow all over: on 2026-10-09 an EPYC 9V74 read every confirmed route 1.27x
// higher than the model's six other runs, and failed six routes on a PR that
// changed no Worker byte (#1273). So the routes themselves say whether a runner
// is off its model: `reference.routes` in the budget file holds each heavy
// route's usual median in reference ms, and a run whose routes read, at the
// median of their ratios to it, more than `reference.drift` off is
// inconclusive (gotcha 57). The median is the point: one route a PR slows can't
// move it, so that route still fails, and only a change that slows over half the
// reference routes reads as a slow host, in which case refitting the references
// shows it in the diff. Over 178 calibrated runs (2026-11-13 to 11-20) ordinary
// runners read between 18% under and 10% over, and the 11 slow EPYC 9V74s
// between 25% and 37% over. The /robots.txt control did this job until
// 2026-11-20 and was dropped: a slow 9V74 slows heavy routes more than a 2 ms
// one, and it read +6.5% on a runner whose routes read 1.24 to 1.40x and failed
// /radar (#1771), while two ordinary runs read 21% and 24% under. The factor
// stays the scale. The control's spread, checked above, missed #1273's runner
// too, at a 0.30 ms floor, because a host that is slow all over reads tight.
//
// THE GATE. --gate exits 1 when a route's median is over its ceiling: GATE_MS,
// or the ceilingMs that config/cpu-budget.json allows it with a reason. An entry
// for a route the sweep doesn't know fails too, and so does one whose route
// answers 5xx. An entry whose route now reads under STALE_MS is printed as
// stale, so the list only shrinks. CI runs it
// with --gate, each failure an annotation on the run. Without --gate it prints,
// writes .build/cpu-sweep.json and exits 0.
//
// REPLAY. Every sample a run took is in its .build/cpu-sweep.json, in order, and
// --replay judges those against --budget and takes none, on the CPU model the
// run recorded. It takes a route's re-samples only where this budget would have
// asked for them, so it reaches the verdict a live run with those readings would
// have, and it exits 2 if this budget wants re-samples the run never took. The
// contract test judges one recorded sweep against every budget it tries this
// way, since on CI's 4 cores each live sweep of the fixture cost 2.5 to 8.5 s
// (2026-10-19).
//
// What it can't see: D1 and R2 are empty, and KV holds only what
// tools/fixtures/cpu-sweep/kv.json seeds, so most data routes render their
// fallback; there's no calendar secret, so /coffee/availability.json answers
// 503; and outbound fetch is refused, so /agent-ready times its error path.
import { spawn } from "node:child_process";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { cpus } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { asRecord } from "../src/worker/lib/parse.ts";
import { warmIcu } from "./lib/warm-icu.ts";

const ROOT = join(import.meta.dirname, "..");
const GATE_MS = 8;
const SCREEN_MS = 4; // printed from here up
const CONFIRM_AT = 0.75; // of the route's ceiling
const CONFIRMS = 4; // so a confirmed route is the median of 5
const SAMPLES = 9; // the control
const FLOOR_MAX_MS = 1; // reference ms
// Half the gate. An entry exists because a route's highest reading, plus 20%, passed
// GATE_MS; a route a little under the gate on one run can still cross it on the
// next, so only a reading this far under says the cost is gone.
const STALE_MS = GATE_MS / 2;
const WIDTH = 2; // children at once: CI has 4 cores, and the build's other background steps share them
const CONTROL = "/robots.txt";
// The routes that take a query, where the first sweep found the heavy ones, then
// the island fragments, which no manifest entry names and which render per
// request (/coffee/slots.html read 18 ms before #1262), and three more that
// tools/route-cpu.ts carried until the two tools became this one. The pages
// come from the site manifest.
const QUERIES = [
  "/photos/query.json",
  "/photos/query.json?q=red+car",
  "/photos/query.json?q=classic+chrome+bridge&limit=100",
  "/search?q=brotli",
  "/search.json?q=brotli",
  "/search.json?q=what+does+he+think+about+agents",
  "/ask?query=dictionary",
  "/finger",
  "/agent-ready",
  "/coffee/availability.json",
  "POST /mcp search_site",
  "/coffee/slots.html",
  "/ledger/lines.html",
  "/inbox/mail.html",
  "/around/snapshot.html",
  "/reading/list.html",
  "/whoareyou/values.html",
  "/garage/dyno/pulls.html",
  "/lens/census/table.html",
  "/photos/grid.html",
  "/rn/tracks.html",
  "/llms-full.txt",
  "/this-page-does-not-exist",
  "POST /mcp tools/list",
];

const { values } = parseArgs({
  options: {
    one: { type: "string" },
    gate: { type: "boolean" },
    markdown: { type: "boolean" },
    routes: { type: "string" },
    bundle: { type: "string", default: join(ROOT, ".cloudflare/output/v1/workers/default/bundle/index.js") },
    budget: { type: "string", default: join(ROOT, "config/cpu-budget.json") },
    out: { type: "string", default: join(ROOT, ".build/cpu-sweep.json") },
    "cold-icu": { type: "boolean" },
    "cold-platform": { type: "boolean" },
    replay: { type: "string" },
  },
});
// absolute, so a relative --bundle names a file rather than a package in the child
const BUNDLE = resolve(values.bundle);

function request(spec: string): Request {
  const [method, path, tool] = spec.startsWith("POST ") ? spec.split(" ") : ["GET", spec];
  const init: RequestInit = {
    method,
    headers: { accept: "text/html,application/json", "accept-encoding": "br", "content-type": "application/json", "mcp-protocol-version": "2025-06-18" },
  };
  // "tools/list" is a JSON-RPC method; any other word names a tool to call.
  if (tool)
    init.body = JSON.stringify(
      tool === "tools/list"
        ? { jsonrpc: "2.0", id: 1, method: tool }
        : { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: tool, arguments: { q: "brotli dictionary" } } },
    );
  return new Request("https://aadhar.sh" + path, init);
}

// ── one sample, in its own process ──────────────────────────────────────────
if (values.one) {
  if (!values["cold-icu"]) await warmIcu();
  registerHooks({
    resolve: (spec, ctx, next) =>
      spec === "cloudflare:workers"
        ? { url: "data:text/javascript,export class WorkerEntrypoint{};export class WorkflowEntrypoint{};export const tracing=undefined;", shortCircuit: true }
        : next(spec, ctx),
  });
  // the Worker logs a line per request; only this process's result goes to stdout
  for (const k of ["log", "info", "warn", "error", "debug"] as const) console[k] = () => {};
  Object.assign(globalThis, {
    fetch: async () => {
      throw new Error("cpu-sweep: outbound fetch refused");
    },
  });
  const miss = { match: async () => undefined, put: async () => {}, delete: async () => false };
  Object.assign(globalThis, { caches: { default: miss, open: async () => miss } });
  const ASSETS = {
    async fetch(input: Request | string) {
      const path = decodeURIComponent(new URL(input instanceof Request ? input.url : input).pathname);
      const file = join(ROOT, ".build/public", path);
      if (path.includes("..") || path.endsWith("/") || !existsSync(file)) return new Response("not found", { status: 404 });
      return new Response(readFileSync(file));
    },
  };
  type KvType = "text" | "json" | "arrayBuffer" | "stream";
  type KvReadOptions = KvType | { type?: KvType; cacheTtl?: number };
  // KV values the sweep seeds, by binding then key, each stored as the string
  // KV would hold. An empty RN_KV timed /reading/list.html's "couldn't reach
  // Curius" fallback (550 B) while production renders 120 links (85 KB), and
  // the real render read 1.5 ms more cold under node. The fixture is the live
  // island's list on 2026-12-18, rebuilt from its HTML: rendered, it matched
  // the live island byte for byte once the class renames were mapped back.
  const seed: Record<string, Record<string, string>> = {};
  const seedPath = "tools/fixtures/cpu-sweep/kv.json";
  const seedFile = asRecord(JSON.parse(readFileSync(join(ROOT, seedPath), "utf8")));
  if (!seedFile) throw new Error(`${seedPath} must be an object of namespaces`);
  for (const [ns, raw] of Object.entries(seedFile)) {
    const values = asRecord(raw);
    if (!values) throw new Error(`${seedPath}: namespace ${ns} must be an object of keys`);
    seed[ns] = Object.fromEntries(Object.entries(values).map(([k, v]) => [k, JSON.stringify(v)]));
  }
  // What each binding kind answers with nothing behind it, the way an empty
  // namespace, database or bucket would.
  const none = async () => null;
  const binding = (kind: string, name = ""): unknown => {
    switch (kind) {
      case "kv": {
        const values = seed[name] ?? {};
        // Parsed on every read, as a json-typed read is in workerd. The Worker
        // names the type both ways: get(key, "json") and get(key, { type, cacheTtl }).
        const read = (key: string, opts?: KvReadOptions) => {
          const raw = values[key];
          if (raw === undefined) return null;
          const type = opts === "text" || opts === "json" || opts === "arrayBuffer" || opts === "stream" ? opts : opts?.type;
          return type === "json" ? JSON.parse(raw) : raw;
        };
        return {
          get: async (key: string, opts?: KvReadOptions) => read(key, opts),
          // Stamped now, so a stale-while-revalidate reader (lib/cache.ts swrKV)
          // takes the value as fresh and starts no rebuild in waitUntil.
          getWithMetadata: async (key: string, opts?: KvReadOptions) => {
            const value = read(key, opts);
            return { value, metadata: value === null ? null : { t: Date.now() } };
          },
          put: none,
          delete: none,
          list: async (opts?: { prefix?: string }) => ({
            keys: Object.keys(values)
              .filter((k) => k.startsWith(opts?.prefix ?? ""))
              .map((k) => ({ name: k })),
            list_complete: true,
          }),
        };
      }
      case "d1": {
        const stmt = {
          bind: () => stmt,
          first: none,
          all: async () => ({ results: [], success: true, meta: {} }),
          run: async () => ({ success: true, meta: {} }),
          raw: async () => [],
        };
        return { prepare: () => stmt, batch: async () => [], exec: async () => ({}) };
      }
      case "r2":
        return { get: none, head: none, put: none, delete: none, list: async () => ({ objects: [], truncated: false, delimitedPrefixes: [] }) };
      case "ae":
        return { writeDataPoint() {} };
      case "ratelimit":
        return { limit: async () => ({ success: true }) };
      case "do":
        // cal asks the ledger in COUNTER which slots are held, and answers its
        // error page when the ledger can't say. A 503 stub here timed that page
        // as /coffee/slots.html from #1939 to 2026-12-26, at a third of the
        // fragment's cost. The real class starts unseeded, as an empty one does.
        if (name === "COUNTER") return memoryCounterNamespace();
        return {
          idFromName: () => ({}),
          idFromString: () => ({}),
          newUniqueId: () => ({}),
          get: () => ({ fetch: async () => new Response("no Durable Object here", { status: 503 }) }),
        };
      case "workflow":
        return { create: async () => ({ id: "local" }), get: async () => ({ status: async () => ({ status: "unknown" }) }) };
      case "version":
        return { id: "local", tag: "", timestamp: "" };
      default:
        return stub();
    }
  };
  // Anything else reads as empty: a callable stub whose calls resolve to null,
  // and whose D1-shaped results are empty.
  const stub = () =>
    new Proxy(function () {}, {
      get: (_, k) => (k === "then" ? undefined : stub()),
      apply: () => Object.assign(Promise.resolve(null), { all: async () => ({ results: [] }), first: async () => null, run: async () => ({}) }),
    });
  // Every binding the config declares is an OWN property, stubbed by its kind,
  // because a route can copy env and a copy keeps only own properties: cal runs
  // on { ...env, BASE_PATH }, and with the bindings only behind the proxy,
  // /coffee/slots.html read env.BOOKINGS as undefined and threw. The proxy still
  // answers any other capitalised name, which is how a secret reads.
  const { memoryCounterNamespace } = await import("./lib/memory-counter.ts");
  const { siteConfig } = await import("./lib/site-config.ts");
  const c = await siteConfig();
  const declared: Record<string, unknown> = { ASSETS, ...c.vars };
  const add = (list: { binding?: string; name?: string }[] | undefined, kind: string) => {
    for (const b of list ?? []) {
      const name = b.binding ?? b.name;
      if (name === undefined) throw new Error(`a ${kind} binding in the site config has neither binding nor name`);
      declared[name] = binding(kind, name);
    }
  };
  add(c.kv_namespaces, "kv");
  add(c.d1_databases, "d1");
  add(c.r2_buckets, "r2");
  add(c.analytics_engine_datasets, "ae");
  add(c.ratelimits, "ratelimit");
  add(c.durable_objects?.bindings, "do");
  add(c.workflows, "workflow");
  for (const k of ["browser", "images", "ai", "analytics"]) if (c[k]?.binding) declared[c[k].binding] = stub();
  if (c.version_metadata?.binding) declared[c.version_metadata.binding] = binding("version");
  const env = new Proxy(declared, { get: (t, k) => (k in t ? Reflect.get(t, k) : /^[A-Z][A-Z0-9_]*$/.test(String(k)) ? stub() : undefined) });
  const ctx = { waitUntil() {}, passThroughOnException() {} };
  const worker = (await import(pathToFileURL(BUNDLE).href)).default;
  const run = async (spec: string) => {
    const r = await worker.fetch(request(spec), env, ctx);
    await r.arrayBuffer();
    return r.status;
  };
  await run(values.one === CONTROL ? "/favicon.ico" : CONTROL); // the warm-up is never the timed route
  // node implements crypto.subtle and body streams in JS it loads and compiles per
  // isolate; workerd binds both natively. Since #1746 every POST body goes through
  // getReader() and a SHA-256 (readResponseCapped), and MCP routes read 4 to 6 ms
  // over their old cost on all three CI models. Measured 2026-11-20, node 26.13 on
  // an M3 Max, 15 paired samples: POST /mcp tools/list 3.48 to 1.42 raw ms with
  // this warm-up, search_site 7.03 to 5.06, and the control and GET routes within
  // 0.15 ms. One digest left the fixture's /digest at 0.27 to 1.87 ms; three, 0.27
  // to 0.43. A worker thread can't take this the way warmIcu does, since the cost
  // is per isolate, so it runs here and touches no Worker code. --cold-platform
  // skips it, as the control.
  if (!values["cold-platform"])
    for (let k = 0; k < 3; k++) {
      await crypto.subtle.digest("SHA-256", new Uint8Array(64));
      const body = new Request("https://warm.invalid/", { method: "POST", body: "{}" }).body;
      if (body === null) throw new Error("a Request built with a string body has a null .body");
      await body.getReader().read();
    }
  // Every byte allocated before this line decides whether a scavenge lands inside
  // the timed request: under --trace-gc, one fired in the window of every /finger
  // and /photos/query.json sample, at the 18.3 MB the nursery filled to, and moving
  // this warm-up moved it (on CI, three passes took /photos/query.json from 13.9 to
  // 17.4 ms; one pass before the bundle import, 12.7 and /finger 20.6 to 14.5).
  // A fresh workerd isolate starts its first request with a near-empty nursery,
  // so a minor GC here does too. Measured 2026-11-20, M3 Max, 5 samples each:
  // /photos/query.json 13.7-20.2 to 10.0-10.7 raw ms, the control unchanged. A
  // full GC doubled the control (2.1 to 4.0 ms on CI), so it's minor only.
  setFlagsFromString("--expose-gc");
  runInNewContext('gc({ type: "minor" })');
  const t0 = process.cpuUsage();
  const status = await run(values.one);
  const d = process.cpuUsage(t0);
  process.stdout.write(JSON.stringify({ ms: (d.user + d.system) / 1000, status }) + "\n");
  process.exit(0);
}

// ── the sweep ───────────────────────────────────────────────────────────────
type Recording = { machine: string; control: { samples: number[] }; rows: { route: string; status: number; raw: number[] }[] };
const recorded: Recording | undefined = values.replay ? JSON.parse(readFileSync(values.replay, "utf8")) : undefined;
if (recorded && !recorded.control.samples) {
  console.error(`cpu-sweep: ${values.replay} has no samples to replay; it predates --replay`);
  process.exit(2);
}
if (!recorded && !existsSync(BUNDLE)) {
  console.error(`cpu-sweep: no bundle at ${BUNDLE}; run bun run perf-budget first, which builds it`);
  process.exit(2);
}
type Budget = {
  machines: Record<string, { factor: number; runs: number }>;
  // each heavy route's usual median in reference ms, and how far a run's routes may read from them
  reference?: { drift: number; routes: Record<string, number> };
  routes: Record<string, { ceilingMs: number; why: string }>;
};
const budget: Budget = JSON.parse(readFileSync(values.budget, "utf8"));
// The scale, from this CPU model to the EPYC 7763. A model with no factor reads
// raw, and --gate judges nothing on it. A replay is judged on the model it ran on.
const machine = recorded?.machine ?? cpus()[0]?.model.trim() ?? "unknown";
const calibrated = machine in budget.machines;
const scale = calibrated ? budget.machines[machine].factor : 1;
const pages: string[] = JSON.parse(readFileSync(join(ROOT, "config/site-manifest.json"), "utf8")).surfaces.map((s: { path: string }) => s.path);
const known = new Set([...pages, ...QUERIES]);
const routes = recorded ? recorded.rows.map((r) => r.route) : values.routes ? values.routes.split(",") : [...known];
for (const r of routes) known.add(r);

const sample = (spec: string) =>
  new Promise<{ ms: number; status: number }>((resolve, reject) => {
    const child = spawn(
      process.execPath,
      [
        import.meta.filename,
        "--one",
        spec,
        "--bundle",
        BUNDLE,
        ...(values["cold-icu"] ? ["--cold-icu"] : []),
        ...(values["cold-platform"] ? ["--cold-platform"] : []),
      ],
      {
        cwd: ROOT,
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    let out = "",
      err = "";
    child.stdout.on("data", (d) => {
      out += d;
    });
    child.stderr.on("data", (d) => {
      err += d;
    });
    child.on("close", () => {
      try {
        resolve(JSON.parse(out.trim().split("\n").at(-1) ?? ""));
      } catch {
        reject(new Error(`cpu-sweep: ${spec} produced no reading\n${err.slice(-800)}`));
      }
    });
  });
async function pool<T>(jobs: (() => Promise<T>)[]): Promise<T[]> {
  const out: T[] = new Array(jobs.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: WIDTH }, async () => {
      while (next < jobs.length) {
        const i = next++;
        out[i] = await jobs[i]();
      }
    }),
  );
  return out;
}
const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[xs.length >> 1];
const iqr = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor((s.length - 1) * 0.75)] - s[Math.floor((s.length - 1) * 0.25)];
};

const ceiling = (route: string) => budget.routes[route]?.ceilingMs ?? GATE_MS;
const confirms = (route: string, firstMs: number) => firstMs * scale >= ceiling(route) * CONFIRM_AT;
let control: number[], screen: Map<string, { ms: number; status: number }>, again: (route: string) => Promise<number[]>;
if (recorded) {
  control = recorded.control.samples;
  const taken = new Map(recorded.rows.map((r) => [r.route, r.raw]));
  screen = new Map(recorded.rows.map((r) => [r.route, { ms: r.raw[0], status: r.status }]));
  again = async (route) => {
    const raw = taken.get(route);
    if (raw === undefined) throw new Error(`the recorded sweep has no samples for ${route}`);
    return raw.slice(1, 1 + CONFIRMS);
  };
  const short = recorded.rows.filter((r) => confirms(r.route, r.raw[0]) && r.raw.length < 1 + CONFIRMS).map((r) => r.route);
  if (short.length) {
    console.error(`cpu-sweep: this budget re-samples ${short.join(", ")}, which ${values.replay} took once; sweep again instead`);
    process.exit(2);
  }
} else {
  // The control is spread through the screening, so it sees the load the routes
  // see rather than a quiet first second.
  const specs = [...routes];
  for (let k = 0; k < SAMPLES; k++) specs.splice(Math.round(((k + 0.5) * specs.length) / SAMPLES), 0, CONTROL);
  const screened = await pool(specs.map((s) => async () => ({ spec: s, ...(await sample(s)) })));
  control = screened.filter((r) => r.spec === CONTROL).map((r) => r.ms);
  screen = new Map(screened.filter((r) => r.spec !== CONTROL).map((r) => [r.spec, r]));
  // one after another, so the run never has more than WIDTH children
  again = async (route) => {
    const ms: number[] = [];
    for (let k = 0; k < CONFIRMS; k++) ms.push((await sample(route)).ms);
    return ms;
  };
}
const floor = iqr(control);
const rows = await pool(
  routes.map((route) => async () => {
    const first = screen.get(route);
    if (first === undefined) throw new Error(`the screen pass never timed ${route}`);
    const raw = [first.ms];
    if (confirms(route, first.ms)) raw.push(...(await again(route)));
    return { route, status: first.status, ms: median(raw) * scale, rawMs: median(raw), ceilingMs: ceiling(route), samples: raw.length, raw };
  }),
);
rows.sort((a, b) => b.ms - a.ms);
const over = rows.filter((r) => r.ms > r.ceilingMs);
const unknown = [...new Set([...Object.keys(budget.routes), ...Object.keys(budget.reference?.routes ?? {})])].filter((r) => !known.has(r));
// An entry's ceiling was fit on the route's real answer, so a 5xx is the sweep
// timing an error page. /coffee/slots.html did from 2026-12-01 to 12-26, and
// read cheap enough that the stale note asked to drop its entry.
const broken = rows.filter((r) => budget.routes[r.route] && r.status >= 500);
const stale = rows.filter((r) => budget.routes[r.route] && r.ms < STALE_MS && !broken.includes(r));
const noisy = floor * scale > FLOOR_MAX_MS;
// How far this run's reference routes, scaled, read from their usual medians:
// a runner slower or faster all over than its model's factor says. Only a
// calibrated run has reference ms to compare, and a run that swept none of the
// reference routes (--routes) has nothing to compare them with.
const refs = calibrated && budget.reference ? budget.reference.routes : {};
const ratios = rows.filter((r) => r.route in refs).map((r) => r.ms / refs[r.route]);
const drift = ratios.length ? median(ratios) - 1 : 0;
const offModel = budget.reference !== undefined && Math.abs(drift) > budget.reference.drift;
const inconclusive = noisy || offModel;
writeFileSync(
  values.out,
  JSON.stringify(
    {
      gateMs: GATE_MS,
      machine,
      calibration: { calibrated, scale },
      control: { median: median(control), iqr: floor, samples: control },
      reference: { drift, routes: ratios.length },
      inconclusive,
      unknown,
      stale: stale.map((r) => r.route),
      broken: broken.map((r) => r.route),
      rows,
    },
    null,
    2,
  ) + "\n",
);

const units = calibrated
  ? `EPYC 7763 ms (x${scale.toFixed(3)} for this CPU model)`
  : `raw ms: config/cpu-budget.json has no factor for this CPU model, so the gate judges nothing`;
const pct = (x: number) => `${x > 0 ? "+" : ""}${Math.round(x * 100)}%`;
const verdict = noisy
  ? `inconclusive: the control's spread was ${(floor * scale).toFixed(2)} ms (over ${FLOOR_MAX_MS})`
  : offModel && budget.reference
    ? `inconclusive: its ${ratios.length} reference routes read a median ${pct(drift)} off their usual EPYC 7763 ms (over ±${Math.round(budget.reference.drift * 100)}%), so this runner is off its model`
    : `${over.length} of ${rows.length} routes over their ceiling, against a ${(floor * scale).toFixed(2)} ms floor`;
const brokenNote = (r: { route: string; status: number }) =>
  `${r.route} answered ${r.status}, so this timed its error page: fix the route, or the binding stub in tools/cpu-sweep.ts it reads`;
const notes = [
  ...broken.map(brokenNote),
  ...unknown.map((r) => `config/cpu-budget.json names ${r}, which the sweep doesn't know`),
  ...stale.map((r) => `${r.route} reads ${r.ms.toFixed(2)} ms, under ${STALE_MS} ms, half the gate: drop its entry from config/cpu-budget.json`),
];
const shown = rows.filter((r) => r.ms > SCREEN_MS || r.ms > r.ceilingMs);
if (values.markdown) {
  // Printed for the log, and appended to the job summary when there is one, so
  // the workflow commands below never land in the summary as text.
  const md =
    [
      `### CPU per request, cold isolate\n\n${verdict}. Units: ${units}, on ${machine}.\n`,
      ...(shown.length
        ? [
            `| route | status | CPU ms (median) | ceiling | samples |\n|---|--:|--:|--:|--:|\n${shown.map((r) => `| \`${r.route}\` | ${r.status} | ${r.ms > r.ceilingMs ? "**" + r.ms.toFixed(2) + "**" : r.ms.toFixed(2)} | ${r.ceilingMs} | ${r.samples} |`).join("\n")}`,
          ]
        : []),
      `\n${rows.length - shown.length} more routes read under ${SCREEN_MS} ms. The control (\`${CONTROL}\`) read ${(median(control) * scale).toFixed(2)} ms.`,
      ...notes.map((n) => `\n- ${n}`),
    ].join("\n") + "\n";
  process.stdout.write(md);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, md);
} else {
  console.log(`cpu-sweep: ${verdict}; units: ${units}; ${machine}; control ${CONTROL} ${(median(control) * scale).toFixed(2)} ms`);
  for (const r of shown)
    console.log(
      `  ${r.ms > r.ceilingMs ? "over " : "     "} ${r.ms.toFixed(2).padStart(6)} ms  ceiling ${String(r.ceilingMs).padStart(4)}  ${String(r.status).padEnd(4)} ${r.route}`,
    );
  for (const n of notes) console.log(`  note: ${n}`);
}
// Under --gate, each failure and each skipped verdict also reach the workflow
// run's annotations, where they read without opening the log.
const judged = calibrated && !inconclusive;
const annotate = (level: "error" | "warning", text: string) =>
  console.log(process.env.GITHUB_ACTIONS ? `::${level} title=CPU per route::${text}` : `cpu-sweep: ${text}`);
if (values.gate) {
  if (!calibrated) annotate("warning", `--gate judged nothing: config/cpu-budget.json has no factor for "${machine}"`);
  else if (inconclusive) annotate("warning", `--gate judged nothing, because the run was ${verdict}`);
  else
    for (const r of over)
      annotate(
        "error",
        `${r.route} read ${r.ms.toFixed(2)} ms, over ${budget.routes[r.route] ? `the ${r.ceilingMs} ms ceiling config/cpu-budget.json allows it` : `the ${GATE_MS} ms gate`}`,
      );
  for (const r of broken) annotate("error", brokenNote(r));
  for (const r of unknown) annotate("error", `config/cpu-budget.json names ${r}, which the sweep doesn't know`);
}
process.exit(values.gate && ((judged && over.length) || unknown.length || broken.length) ? 1 : 0);
