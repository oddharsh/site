// ── every configured cron, fired once in the pinned workerd ──────────────────
// cloudflare.config.ts declares Cron Triggers and nothing in this repo ever invoked
// `scheduled()`. The route oracle sweeps fetch routes, lib/cron.ts's matcher is
// pinned in isolation, and every job behind the dispatcher is written to swallow
// its own failures, because "a cron has no response, no status, and no visitor to
// complain". So a cron could be misrouted, or route correctly into a job that
// quietly did nothing, and every check stayed green. This file boots the real
// Worker in bare workerd (tools/lib/workerd-boot.ts), fires each configured cron
// once through a trigger Worker that calls its scheduled() over a service
// binding, the way workerd's own cron Worker does, and asks each job to show its
// work. It booted wrangler's createTestHarness (Miniflare) until 2026-12-05.
//
// THE CRON LIST IS READ FROM cloudflare.config.ts, never copied here, so a new
// cron is fired by existing. A cron that reaches a job with no entry in
// JOB_EVIDENCE fails by name, which is how a new one gets an observable written
// for it.
// The floor of 4 stops a config reader that stops matching from passing over
// zero crons.
//
// WHY A FIXTURE WORKER RATHER THAN cloudflare.config.ts ITSELF. Three things have to
// be in the isolate before the first cron runs, and none of them can be done
// from outside it:
//   1. OUTBOUND fetch is replaced by a stub that answers every request locally
//      and RECORDS it. workerd reaches the real internet by default, so the stub has to be
//      globalThis.fetch inside the isolate. Installed at module scope, it also
//      covers anything a cron leaves running (Workflow instances, waitUntil).
//   2. A RECORDING TRACER is handed to lib/trace.ts's installTracing, after
//      index.ts has installed the runtime's (which is inert locally). Every job
//      opens named spans with attributes, so the spans ARE the per-job evidence
//      a quiet job cannot fake: a job that did nothing opens nothing.
//   3. The Analytics Engine bindings are swapped for recorders and BROWSER for a
//      tripwire on the env handed to scheduled(), so the probe's data point is
//      readable and a cron that reaches for a real browser fails loudly.
//   4. console is recorded too, and CensusWorkflow is the real class with each
//      step's body swapped (below). Miniflare read logs and mocked steps from
//      outside; bare workerd has neither door.
// The fixture also answers the test's seeds and reads under RECORD_PATH, since
// nothing outside the isolate holds its env.
// The fixture imports the real src/worker/index.ts (and re-exports its classes,
// so the Durable Object and both Workflows bind), which is why gotcha 16 holds:
// `cloudflare:workers` is still imported by index.ts alone. The generated config
// is cloudflare.config.ts with main, assets and the build step swapped, so bindings,
// crons, flags and compatibility date stay production's.
//
// NOTHING LEAVES THE MACHINE. Bindings are workerd's local ones (KV, D1, the
// Workflow engine), the config lives in a temp directory with no .dev.vars, and
// the only secret is an Ed25519 key minted here for the signer. Every outbound
// request is attributed to a job allowed to make it, and a request no job
// accounts for, or one aimed back at this site's own origin, fails the test.
//
// WHAT THIS DOES NOT COVER, on purpose:
//   - The census's per-host scan. Each Workflow instance runs the real run(),
//     but its `scan <label>` step answers a fixed result, so this proves the sweep creates one runnable instance per roster
//     host, and not what censusScanOne does inside one. That is a scan of 16
//     third-party origins, and census.ts's own contract tests own its logic.
//   - Any job's success path against a real upstream. The stub serves a fixed
//     HTML page, so Spotify's embed parse and Luma's JSON parse fail, and the
//     test asserts they fail COUNTED (rn.track_failed, the serendipity summary
//     line) rather than silently. What a real payload does needs a real payload.
//   - Webmention POSTs. The stub page advertises no endpoint, so discovery ends
//     at "none", which is the common production outcome too.
//
// It found a real bug on its first run: every census instance id carried the
// dot from its host label, the Workflows binding refused all 16, and the sweep
// reported `partial` on a span nobody reads. See censusInstanceId.
//
// THE CONTROL, run before this was committed: deleting the `41 5` arm from
// lib/cron.ts's cronJob() sends that cron to `cron.unmatched`, and this test
// fails naming the cron and the unmatched span; restoring the arm goes green.
import { mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { readdirSync, readFileSync } from "node:fs";
import { parseJsonc } from "../../../tools/lib/jsonc.ts";
import { REMOTE_ONLY_KEYS } from "../../../tools/lib/site-config.ts";
import { bootWorker } from "../../../tools/lib/workerd-boot.ts";
import { linkServedTree, planServedTree } from "../../../tools/lib/served-tree.ts";
import { CENSUS_ROSTER } from "../census.ts";
import { AROUND_SUBREQUEST_LIMIT, AROUND_SUBREQUEST_RESERVE, NEIGHBORS } from "../around.ts";
import { SUBREQUEST_BUDGET, citationsIn } from "../webmention-send.ts";
import { SUBREQUEST_CAP_FREE } from "../lib/budget.ts";
import { privateHostBlocked } from "../lib/public-fetch.ts";
import { ROOT, assert, test } from "../../../tools/tests/contract-shared.ts";
import { configText } from "../../../tools/tests/contract-config.ts";

const at = (rel) => fileURLToPath(new URL(rel, ROOT));
const ORIGIN = "https://aadhar.sh";
// A path no document or route claims, so the asset layer misses and the
// fixture Worker answers it.
const RECORD_PATH = "/__cron-harness";

const workerSource = (index, trace, census) => `
import site, { CensusWorkflow as RealCensus } from ${JSON.stringify(index)};
import { installTracing } from ${JSON.stringify(trace)};
import { CENSUS_ROSTER, censusInstanceId } from ${JSON.stringify(census)};
export * from ${JSON.stringify(index)};

const spans = [], outbound = [], points = [], tripped = [], logs = [], censusRuns = [];
let cron = null;

for (const level of ["log", "info", "warn", "error", "debug"]) {
  const original = console[level].bind(console);
  console[level] = (...args) => { logs.push({ cron, level, message: args.map(String).join(" ") }); original(...args); };
}

// The real run(), with each step's body swapped for a fixed result, which is
// what the harness's introspector did with mockStepResult. A step under another
// name, or another step method, still reaches the real Workflow and shows here.
export class CensusWorkflow extends RealCensus {
  async run(event, step) {
    const steps = [];
    const mocked = {
      do(name, ...rest) {
        steps.push(name);
        return step.do(name, ...rest.slice(0, -1), async () => ({ ok: true, host: event.payload.label, mocked: true }));
      },
    };
    const out = await super.run(event, mocked);
    censusRuns.push({ label: event.payload.label, ymd: event.payload.ymd, steps });
    return out;
  }
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Every roster host's instance for the day the runs name, once each has run
// and the engine reads it complete, or after 10 s, whichever comes first.
async function censusState(env) {
  let statuses = [];
  for (let i = 0; i < 200; i++) {
    const ymds = [...new Set(censusRuns.map((r) => r.ymd))];
    statuses = [];
    for (const ymd of ymds) {
      for (const host of CENSUS_ROSTER) {
        const id = censusInstanceId(ymd, host);
        try { statuses.push({ id, ...(await (await env.CENSUS_WORKFLOW.get(id)).status()) }); }
        catch (e) { statuses.push({ id, status: "missing", error: String((e && e.message) || e) }); }
      }
    }
    if (censusRuns.length >= CENSUS_ROSTER.length && statuses.every((s) => s.status === "complete")) break;
    await wait(50);
  }
  return { runs: censusRuns, statuses };
}

// The test's seeds and reads, since nothing outside the isolate holds env.
async function harness(path, request, env) {
  if (path === "/census") return Response.json(await censusState(env));
  const body = await request.json();
  if (path === "/kv") {
    await env[body.binding].put(body.key, body.value);
    return new Response(null, { status: 204 });
  }
  if (path === "/sql") {
    const db = env[body.binding];
    if (body.mode === "batch") return Response.json(await db.batch(body.statements.map((sql) => db.prepare(sql))));
    const statement = db.prepare(body.sql).bind(...(body.params ?? []));
    return Response.json(body.mode === "first" ? await statement.first() : await statement.all());
  }
  return new Response("unknown harness path", { status: 404 });
}

installTracing({
  enterSpan(name, fn) {
    const rec = { cron, name, attrs: {}, status: "open" };
    spans.push(rec);
    const span = { setAttribute(k, v) { rec.attrs[k] = v; }, end() {}, isTraced: true };
    const fail = (e) => { rec.status = "error"; rec.error = String((e && e.message) || e); throw e; };
    let out;
    try { out = fn(span); } catch (e) { fail(e); }
    if (out && typeof out.then === "function") return out.then((v) => { rec.status = "ok"; return v; }, fail);
    rec.status = "ok";
    return out;
  },
});

const ROBOTS = "User-agent: *\\nAllow: /\\n";
const PAGE = "<!doctype html><html><head><title>stub</title></head><body><p>stub</p></body></html>";
globalThis.fetch = async function outboundStub(input, init) {
  const request = new Request(input, init);
  const url = new URL(request.url);
  outbound.push({ cron, method: request.method, url: request.url, host: url.hostname, cookie: request.headers.has("cookie") });
  if (url.pathname === "/robots.txt") return new Response(ROBOTS, { headers: { "content-type": "text/plain" } });
  return new Response(PAGE, { headers: { "content-type": "text/html; charset=utf-8" } });
};

const dataset = (binding) => ({ writeDataPoint(point) { points.push({ cron, binding, point }); } });
const tripwire = (binding) => new Proxy({}, {
  get(_, prop) {
    tripped.push({ cron, binding, prop: String(prop) });
    throw new Error(binding + " is off limits to a cron under test");
  },
});

export default {
  async fetch(request, env, ctx) {
    const path = new URL(request.url).pathname;
    if (path === ${JSON.stringify(RECORD_PATH)}) {
      if (request.method === "DELETE") {
        spans.length = 0; outbound.length = 0; points.length = 0; tripped.length = 0; logs.length = 0; censusRuns.length = 0; cron = null;
        return new Response(null, { status: 204 });
      }
      return Response.json({ spans, outbound, points, tripped, logs });
    }
    if (path.startsWith(${JSON.stringify(`${RECORD_PATH}/`)})) return harness(path.slice(${RECORD_PATH.length}), request, env);
    return site.fetch(request, env, ctx);
  },
  async scheduled(event, env, ctx) {
    cron = event.cron;
    return site.scheduled(event, {
      ...env,
      PERF_PROBE: dataset("PERF_PROBE"),
      BOT_LEDGER: dataset("BOT_LEDGER"),
      SPECULATION: dataset("SPECULATION"),
      BROWSER: tripwire("BROWSER"),
      // Present, so the serendipity tick's tag gate opens and it dispatches;
      // a tripwire, so a cron that calls Workers AI itself fails loudly. The
      // tag pass runs in the invocation it dispatches to, whose env is the
      // boot's and has no AI, which is what the serendipity check reads.
      AI: tripwire("AI"),
    }, ctx);
  },
};
`;

// Seeds, so the jobs that start from stored state have some to start from. None
// of them is a credential: the playlist and track ids are shaped like Spotify's
// and name nothing, and the Luma "session" is a label the stub never checks.
const PLAYLIST = "0123456789abcdefABCDEF";
const TRACKS = ["1111111111aaaaaaaaaaAA", "2222222222bbbbbbbbbbBB"];
// Hand-kept on purpose, like every host rule below: an allowlist derived from
// the code under test would grow with it and could never catch a new host.
const LUMA_HOST = "api2.luma.com";
const SPOTIFY_HOST = "open.spotify.com";
const ALGOLIA_HOST = "hn.algolia.com";
const READING = ["https://example.org/first-essay", "https://example.org/second-essay"];
const NEIGHBOR_HOSTS = new Set(NEIGHBORS.map((n) => new URL(n.url).hostname));

/** What the fixture Worker hands back from RECORD_PATH for one fired cron.
 *
 *
 * */
type RecordedSpan = { cron: string; name: string; attrs: Record<string, any>; status: string; error?: string };
type RecordedFetch = { cron: string; method: string; url: string; host: string; cookie: boolean };
type Recording = {
  spans: RecordedSpan[];
  outbound: RecordedFetch[];
  points: { cron: string; binding: string; point: any }[];
  tripped: { cron: string; binding: string; prop: string }[];
  logs: { cron: string; level: string; message: string }[];
};
/** The fixture's census read: what each instance ran, and what the binding says of it. */
type CensusState = { runs: { label: string; ymd: string; steps: string[] }[]; statuses: { id: string; status: string; error?: string }[] };

const only = (spans, name) => {
  const hits = spans.filter((s) => s.name === name);
  assert.equal(hits.length, 1, `expected exactly one ${name} span, got ${hits.length}`);
  assert.equal(hits[0].status, "ok", `${name} ${hits[0].status}: ${hits[0].error ?? ""}`);
  return hits[0].attrs;
};

// What each job must show for itself, keyed by the cron span the dispatcher
// opens. `explains` claims outbound requests: every request a cron made has to
// be claimed by one of the jobs that ran on that tick, or the test fails.
// `ceiling` is the most subrequests the job can spend, where its module
// declares one; the jobs that run on one tick must sum to Workers Free's 50
// (contract-no-cron-tick-outspends-the-subrequest-cap has why). A job with no
// ceiling here budgets in its own module and its own tests.
const JOB_EVIDENCE = {
  "cron.home_probe": {
    async check({ run }) {
      const probe = run.points.filter((p) => p.binding === "PERF_PROBE");
      assert.equal(probe.length, 1, "the home probe wrote no PERF_PROBE data point, which is its whole output");
      assert.deepEqual(probe[0].point.indexes, ["home"]);
      assert.ok(probe[0].point.doubles[1] >= 0, "the probe recorded the tracks fragment as thrown");
      assert.equal(only(run.spans, "home.grid.render")["home.grid.served"], true, "the grid fragment did not render");
    },
    explains: () => false,
  },
  "cron.rn_enrich": {
    async check({ run }) {
      const rn = only(run.spans, "rn.enrich");
      assert.equal(rn["rn.tracks_total"], TRACKS.length, "enrich never reached the seeded playlist");
      // The stub page has no __NEXT_DATA__, so every embed fails, and it has to
      // fail COUNTED rather than as a cap or as nothing.
      assert.equal(rn["rn.track_failed"], TRACKS.length, "a failed embed was not counted as one");
      assert.equal(rn["rn.capped"], false);
      for (const id of TRACKS) {
        assert.ok(
          run.outbound.some((o) => o.url.startsWith(`https://${SPOTIFY_HOST}/embed/track/${id}`)),
          `enrich never asked for track ${id}'s embed`,
        );
      }
    },
    explains: (o) => o.host === SPOTIFY_HOST,
  },
  "cron.reading_hn": {
    async check({ run }) {
      const hn = only(run.spans, "reading.hn");
      assert.equal(hn["reading.links"], READING.length, "the HN job never reached the seeded reading list");
      // The stub answers HTML, so every Algolia answer fails to parse, and it
      // has to fail COUNTED rather than as a cap, a skip, or nothing.
      assert.equal(hn["reading.hn_failed"], READING.length, "a failed lookup was not counted as one");
      assert.equal(hn["reading.hn_capped"], false);
      for (const link of READING) {
        const path = new URL(link).pathname;
        assert.ok(
          run.outbound.some((o) => o.host === ALGOLIA_HOST && new URL(o.url).searchParams.get("query")?.endsWith(path)),
          `the HN job never asked about ${link}`,
        );
      }
    },
    explains: (o) => o.host === ALGOLIA_HOST,
  },
  "cron.census": {
    async check({ run, worker }) {
      const sweep = only(run.spans, "census.sweep");
      assert.equal(sweep["census.roster"], CENSUS_ROSTER.length);
      assert.equal(sweep["census.failed"], 0, `the sweep failed to create instances: ${sweep["census.error"]}`);
      assert.equal(sweep["census.created"], CENSUS_ROSTER.length, "the sweep did not create one instance per roster host");
      assert.equal(sweep["census.outcome"], "dispatched");
      const census = (await (await worker.fetch(`${RECORD_PATH}/census`)).json()) as CensusState;
      assert.deepEqual(
        Object.fromEntries(census.runs.map((r) => [r.label, r.steps])),
        Object.fromEntries(CENSUS_ROSTER.map((s) => [s.label, [`scan ${s.label}`]])),
        "each roster host's instance should run once, through its one scan step",
      );
      assert.equal(census.runs.length, CENSUS_ROSTER.length, "an instance ran more than once");
      assert.equal(census.statuses.length, CENSUS_ROSTER.length, "the Workflow binding does not hold one instance per host");
      for (const s of census.statuses) assert.equal(s.status, "complete", `${s.id} is ${s.status}${s.error ? `: ${s.error}` : ""}`);
    },
    explains: () => false,
  },
  "cron.webmention_send": {
    ceiling: SUBREQUEST_BUDGET,
    async check({ run, worker, query }) {
      const send = only(run.spans, "webmention.send");
      assert.ok(send["webmention.pages_read"] >= 1, "the sender read none of this site's own pages");
      // A marker row is written per page swept, so the table is the job's own
      // record of what it read, independent of the span.
      const markers = await query("SOCIAL_DB", "SELECT source FROM webmentions_sent WHERE source = target");
      assert.equal(markers.results.length, send["webmention.pages_read"], "a page read left no marker row");
      // Re-read every page it swept through the same Worker, and hold each
      // discovery it made to a citation on one of them.
      const cited = new Set();
      for (const { source } of markers.results) {
        const page = await worker.fetch(new URL(source).pathname);
        for (const target of citationsIn(await page.text(), ORIGIN)) cited.add(target);
      }
      const discoveries = run.spans.filter((s) => s.name === "webmention.discover").length;
      assert.ok(discoveries >= 1, "the sender discovered nothing on the pages it read");
      assert.equal(run.outbound.filter((o) => cited.has(o.url)).length, discoveries, "a discovery went somewhere other than a citation on a page it read");
      return { cited };
    },
    explains: (o, { cited }) => cited.has(o.url),
  },
  "cron.around": {
    ceiling: AROUND_SUBREQUEST_LIMIT + AROUND_SUBREQUEST_RESERVE,
    async check({ run }) {
      const crawl = only(run.spans, "around.crawl");
      assert.equal(crawl["around.neighbors"], NEIGHBORS.length);
      assert.equal(crawl["around.crawled"], NEIGHBORS.length, `around crawled ${crawl["around.crawled"]} of ${NEIGHBORS.length}`);
      only(run.spans, "around.publish");
      const asked = new Set(run.outbound.filter((o) => NEIGHBOR_HOSTS.has(o.host)).map((o) => o.host));
      assert.equal(asked.size, NEIGHBOR_HOSTS.size, "a neighbor was never asked");
    },
    explains: (o) => NEIGHBOR_HOSTS.has(o.host),
  },
  "cron.serendipity": {
    async check({ run, query }) {
      // The error the stub provokes returns rather than throws, which is the
      // case sync health exists for: the span and the D1 record must both say
      // the tick failed while the cron wrapper completes normally.
      const sync = only(run.spans, "serendipity.sync");
      assert.equal(sync["serendipity.ok"], false, "a sync whose every set failed read as ok");
      assert.equal(sync["serendipity.sets"], 1);
      const row = await query("SERENDIPITY_DB", "SELECT value FROM settings WHERE key = 'serendipity_sync_last_attempt'", "first");
      assert.ok(row, "the tick wrote no last-attempt record");
      assert.equal(JSON.parse(row.value).ok, false);
      const luma = run.outbound.filter((o) => o.host === LUMA_HOST);
      assert.ok(luma.length >= 1 && luma.every((o) => o.cookie), "the sync never asked Luma with the seeded session");
      // The summary line is the LAST thing cronSerendipity does, so it proves
      // the sweep ran to the end rather than stopping at the first fetch.
      const summary = run.logs
        .map((l) => {
          try {
            return JSON.parse(l.message);
          } catch {
            return null;
          }
        })
        .find((m) => m && m.cron === "serendipity");
      assert.ok(summary, "the serendipity sweep never logged its summary");
      assert.equal(summary.events[0]?.label, "cron-test", "the sweep did not read the seeded cookie set");
      assert.ok(summary.events[0]?.error, "the stub answers HTML, so the event sync should report an error");
      // The tag pass is a self-dispatch (gotcha 64), and /serendipity* is a ROUTE, which a
      // same-zone fetch() cannot reach: production sent all 55 tag POSTs from
      // 2026-10-02 to 10-14 to the absent origin and logged 522 for each.
      // Only a loopback through ctx.exports reaches the handler. "no AI
      // binding" comes from tagEvents in the callee, whose boot env has no
      // AI, so reading it proves the POST crossed into a fresh invocation. A
      // global fetch would land on the stub, which the outbound loop refuses.
      assert.deepEqual(summary.tag, { skipped: "no AI binding" }, "the tag dispatch never reached the tag handler");
      // The bio passes are the same kind of self-dispatch, read the same way.
      assert.deepEqual(summary.companies, { skipped: "no AI binding" }, "the company dispatch never reached the company handler");
      assert.deepEqual(summary.roles, { skipped: "no AI binding" }, "the role dispatch never reached the role handler");
    },
    explains: (o) => o.host === LUMA_HOST,
  },
};

// workerd-boot.ts writes aadhar-counter's module with Bun.build, so under
// `test:node` this file has no boot.
const needs = typeof Bun === "undefined" && "the boot bundles aadhar-counter with Bun.build";
test("every configured cron reaches its job, completes, and makes no request no job accounts for", { skip: needs }, async () => {
  const site = parseJsonc(await configText("cloudflare.config.ts"));
  const crons = site.triggers?.crons ?? [];
  assert.ok(crons.length >= 4, `read ${crons.length} crons from cloudflare.config.ts; the reader has stopped matching`);

  const dir = realpathSync(mkdtempSync(join(tmpdir(), "crons-")));
  let stop: (() => Promise<void>) | undefined;
  try {
    // The served tree for SELF_FETCH, which is how the webmention sender reads
    // this site's pages. A handful of symlinks rather than dev-stage's farm,
    // because that one writes .dev-assets into the repository a dev server may be
    // serving from.
    // The farm comes from served-tree's own adapter, so a directory both roots
    // provide (garage/, since /garage/round-trip's Markdown authors in
    // src/content) is made for real and merged rather than linked twice.
    const assets = join(dir, "assets");
    await linkServedTree(await planServedTree({ cwd: at("."), roots: ["src/pages", "src/content"] }), assets, { cwd: at(".") });
    symlinkSync(at("public/images"), join(assets, "images"));

    writeFileSync(join(dir, "worker.js"), workerSource(at("src/worker/index.ts"), at("src/worker/lib/trace.ts"), at("src/worker/census.ts")));

    // workerd refuses the `alg: "Ed25519"` a current WebCrypto exports ("does not
    // match requested Ed25519 curve"), and the signer hands the JWK straight to
    // importKey, so the member goes. Without a usable key every signed read throws
    // before it reaches fetch, which reads as a crawl that ran and found nothing.
    const pair = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
    const { alg: _alg, ...jwk } = await crypto.subtle.exportKey("jwk", pair.privateKey);

    const config = {
      ...site,
      main: join(dir, "worker.js"),
      minify: false,
      assets: { ...site.assets, directory: assets },
      // Secrets are text bindings, as vars are. SYNC_SECRET gates the serendipity
      // self-dispatches on both ends: the cron only sends one with it set, and
      // the handler checks the header.
      vars: { ...site.vars, RN_SIGNING_KEY_JWK: JSON.stringify(jwk), SYNC_SECRET: "cron-test-sync" },
    };
    delete config.build;
    delete config.no_bundle; // worker.js imports the TypeScript source, which wrangler must bundle
    delete config.secrets;
    // CI holds no Cloudflare credential, and the Workers AI and Analytics SQL
    // bindings cannot boot without one (REMOTE_ONLY_KEYS in
    // tools/lib/site-config.ts has the measurements).
    for (const key of REMOTE_ONLY_KEYS) delete config[key];

    // aadhar-counter boots beside the site, since COUNTER binds it
    // (counter/cloudflare.config.ts) and workerd refuses a binding to an undefined service.
    const worker = await bootWorker({ config, trigger: true });
    const post = async (path, body) => {
      const response = await worker.fetch(`${RECORD_PATH}${path}`, { method: "POST", body: JSON.stringify(body) });
      assert.ok(response.ok, `${path} answered ${response.status}: ${await response.clone().text()}`);
      return response;
    };
    const query = async (binding, sql, mode = "all") => (await post("/sql", { binding, sql, mode })).json();
    // The serendipity schema is applied by hand in production, so the test
    // applies its migrations, in order, as wrangler's harness did. D1's exec()
    // reads one statement per line, so each file goes as one batch of
    // statements, split where a line ends in `;`. That split is exact for these
    // files: no statement holds a `;` before its end, and comments are whole
    // `--` lines. A migration that breaks either fails here as a SQL error.
    const migrations = at("serendipity/migrations");
    for (const file of readdirSync(migrations)
      .filter((name) => name.endsWith(".sql"))
      .sort()) {
      const code = readFileSync(join(migrations, file), "utf8")
        .split("\n")
        .filter((line) => !line.trimStart().startsWith("--"))
        .join("\n");
      const statements = code.split(/;\s*$/m).filter((sql) => sql.trim() !== "");
      await post("/sql", { binding: "SERENDIPITY_DB", statements, mode: "batch" });
    }
    const kv = (key, value) => post("/kv", { binding: "RN_KV", key, value });
    await kv("playlist-id", PLAYLIST);
    await kv(`tracks:${PLAYLIST}`, JSON.stringify({ tracks: TRACKS.map((id) => ({ id, name: id, artists: [] })) }));
    await kv("curius:links", JSON.stringify({ items: READING.map((link) => ({ link, title: link, created: "2026-09-28T00:00:00Z" })) }));
    await post("/sql", {
      binding: "SERENDIPITY_DB",
      sql: "INSERT INTO user_cookies (user_key, cookies_json, label, enabled) VALUES (?, ?, ?, 1)",
      params: ["cron-test", JSON.stringify({ cookies: [{ name: "luma.auth-session-key", value: "cron-test" }] }), "cron-test"],
      mode: "run",
    });
    stop = worker.stop;

    const reached = new Set();
    for (const cron of crons) {
      await worker.fetch(RECORD_PATH, { method: "DELETE" });
      const result = await worker.scheduled(cron);
      const run = (await (await worker.fetch(RECORD_PATH)).json()) as Recording;
      const label = `cron "${cron}"`;

      assert.equal(result.outcome, "ok", `${label} threw out of scheduled()`);
      assert.deepEqual(run.tripped, [], `${label} reached for a binding that leaves the machine`);

      const jobs = run.spans.filter((s) => s.name.startsWith("cron."));
      assert.ok(jobs.length >= 1, `${label} opened no cron span, so scheduled() never dispatched it`);
      for (const job of jobs) {
        assert.notEqual(job.name, "cron.unmatched", `${label} matched no job in lib/cron.ts`);
        assert.equal(job.attrs["cron.schedule"], cron, `${job.name} ran under the wrong schedule`);
        assert.equal(job.status, "ok", `${label} ${job.name} threw: ${job.error}`);
        assert.ok(JOB_EVIDENCE[job.name], `${label} reached ${job.name}, which has no evidence check here; add one`);
        reached.add(job.name);
      }

      // The pin the shared 41 5 tick failed every day from 2026-09-14: the
      // jobs THIS tick actually dispatched, summed.
      const ceiling = jobs.reduce((sum, job) => sum + (JOB_EVIDENCE[job.name].ceiling ?? 0), 0);
      assert.ok(
        ceiling <= SUBREQUEST_CAP_FREE,
        `${label} runs ${jobs.map((j) => j.name).join(" + ")}, which can spend ${ceiling} subrequests in one invocation`,
      );

      const context: Record<string, any> = {};
      for (const job of jobs) {
        Object.assign(context, await JOB_EVIDENCE[job.name].check({ run, worker, query }));
      }
      for (const o of run.outbound) {
        assert.ok(o.host !== new URL(ORIGIN).hostname && !privateHostBlocked(o.host), `${label} fetched ${o.url}, which is this site or a private host`);
        assert.ok(
          jobs.some((job) => JOB_EVIDENCE[job.name].explains(o, context)),
          `${label} fetched ${o.url}, which no job on that tick accounts for`,
        );
      }
    }
    // A job the table expects and no cron reached means a cron was routed
    // somewhere else, or a trigger was deleted without its job.
    assert.deepEqual(
      [...reached].sort((a, b) => (String(a) < String(b) ? -1 : String(a) > String(b) ? 1 : 0)),
      Object.keys(JOB_EVIDENCE).sort(),
      "the configured crons did not reach exactly the jobs this test knows",
    );
  } finally {
    await stop?.();
    rmSync(dir, { recursive: true, force: true });
  }
});
