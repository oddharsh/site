// cal/test/harness.ts — the bindings half of cal's suite, on bare workerd.
//
// bootCal() boots cal/wrangler.test.toml through `workerd serve`, on the
// workerd binary the pinned wrangler resolves (tools/lib/workerd-serve.ts), and
// hands back an env whose BOOKINGS and COUNTER are thin HTTP clients for that
// Worker's real KV and real Counter Durable Object. The route code itself runs
// HERE, in bun, imported straight from cal/src (preload.ts is what makes that
// import possible), so a test can stub `globalThis.fetch` and read what the
// worker would have sent to Resend. Bindings in workerd and code on the host is
// the split this suite has had since 2026-09-02.
//
// Until 2026-12-05 the bindings came from wrangler's createTestHarness, whose
// Miniflare hands back MAGIC PROXIES for them. Miniflare is a node layer
// between the tests and workerd that production doesn't have (gotcha 38). Bare
// workerd has no proxy, so harness-entry.ts carries a door of its own: POST
// /kv/<method> for the 4 KV calls cal makes, and /do for the ledger's fetch.
// Running the routes inside workerd instead was the other design; it would
// move every fetch stub in index.test.ts behind a capnp outbound service, and
// the door is the smaller change for the same bindings.
//
// The door's requests go out on bun's own fetch, captured by preload.ts before
// tools/lib/no-network.ts arms its tripwire, so they reach only the 127.0.0.1
// port workerd reports and are never a test's stub or a recorded escape.
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { asList, asRecord, asText } from "../../src/worker/lib/parse.ts";
import { startWorkerd } from "../../tools/lib/workerd-boot.ts";
import { LEDGER_NAME } from "../src/ledger.ts";
import { DOOR_FETCH } from "./preload.ts";

// The [vars] wrangler.test.toml must declare, every one a string, which is
// what a Workers var is. The three secrets the suite needs (SIGNING_SECRET,
// ICAL_URL, RESEND_API_KEY) are deliberately absent from the TOML, so a test
// that needs them spreads them over `env`.
const VAR_NAMES = [
  "HOST_TIMEZONE",
  "WORKING_HOURS_START",
  "WORKING_HOURS_END",
  "WORKING_DAYS",
  "SLOT_MINUTES",
  "BUFFER_MINUTES",
  "MIN_NOTICE_HOURS",
  "MAX_LOOKAHEAD_DAYS",
  "DAILY_LIMIT",
  "WEEKLY_LIMIT",
  "HOST_NAME",
  "HOST_EMAIL",
  "HOST_PUBLIC_URL",
  "EVENT_TITLE",
  "PENDING_TTL_DAYS",
] as const;

/** The KV calls cal/src and this suite make, and no others. */
export interface KvDoor {
  get(key: string, type?: "text" | "json"): Promise<any>;
  put(key: string, value: string): Promise<void>;
  list(options?: { prefix?: string; cursor?: string }): Promise<{ keys: { name: string }[]; list_complete: boolean; cursor?: string }>;
  delete(key: string): Promise<void>;
}

/** The ledger's one call shape: a named object, and fetch on its stub. */
export interface LedgerDoor {
  idFromName(name: string): string;
  get(id: string): { fetch(url: string, init?: RequestInit): Promise<Response> };
}

export type CalEnv = Record<(typeof VAR_NAMES)[number], string> & { BOOKINGS: KvDoor; COUNTER: LedgerDoor };

// clearBookings bounds: 20 pages is 20,000 keys, past anything a test writes.
const CLEAR_PAGES_MAX = 20;
const CLEAR_DELETES_AT_ONCE = 50;
// workerd's KV makes 1 fsync per put or delete. On ubuntu-latest's disk that
// fsync took 0.33 to 2.53 ms, so booking.test.ts's 1001-key test (about 2,000
// fsyncs) ran 0.7 to 5 s and crossed bun's 5 s clock; on /dev/shm it took
// 0.016 ms (run 47905021047, 2026-12-07). macOS has no /dev/shm, and needs
// none: its fsync skips the drive flush and took 0.07 ms. So a CI runner
// without /dev/shm is an error here, and anywhere else uses the OS temp dir.
const HAS_SHM = existsSync("/dev/shm");
if (process.env.CI === "true" && !HAS_SHM) {
  throw new Error("cal harness: CI has no /dev/shm, and workerd's KV on a runner disk times out booking.test.ts; run on a runner with tmpfs at /dev/shm");
}
const SCRATCH_ROOT = HAS_SHM ? "/dev/shm" : tmpdir();
const CONFIG = fileURLToPath(new URL("../wrangler.test.toml", import.meta.url).href);

// What `workerd serve` boots: the TOML's bindings and date, its `main` bundled
// to one module, and each SQLite migration class declared the way serve takes
// a Durable Object class (forWorkerdServe in tools/lib/workerd-serve.ts).
async function serveConfig(toml: Record<string, unknown>, dir: string): Promise<string> {
  const main = join(CONFIG, "..", asText(toml.main, "?"));
  const built = await Bun.build({ entrypoints: [main], target: "browser", format: "esm", external: ["cloudflare:*"] });
  if (!built.success) throw new Error(`cal harness: bundling ${main} failed: ${built.logs.map((log) => log.message).join("\n")}`);
  writeFileSync(join(dir, "index.js"), await built.outputs[0].text());
  const classes = asList(toml.migrations).flatMap((m) => asList(asRecord(m)?.new_sqlite_classes).map((c) => asText(c, "?")));
  const config = {
    name: toml.name,
    main: "index.js",
    no_bundle: true,
    compatibility_date: toml.compatibility_date,
    compatibility_flags: toml.compatibility_flags,
    kv_namespaces: toml.kv_namespaces,
    durable_objects: toml.durable_objects,
    exports: Object.fromEntries(classes.map((c) => [c, { type: "durable-object", storage: "sqlite" }])),
  };
  const path = join(dir, "wrangler.json");
  writeFileSync(path, JSON.stringify(config));
  return path;
}

function varsOf(toml: Record<string, unknown>): Record<(typeof VAR_NAMES)[number], string> {
  const declared = asRecord(toml.vars) ?? {};
  const extra = Object.keys(declared).filter((name) => !(VAR_NAMES as readonly string[]).includes(name));
  if (extra.length > 0) throw new Error(`cal harness: wrangler.test.toml declares vars VAR_NAMES does not: ${extra.join(", ")}`);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the loop below fills every VAR_NAMES key or throws, which TypeScript can't track per key
  const vars = {} as Record<(typeof VAR_NAMES)[number], string>;
  for (const name of VAR_NAMES) {
    const value = asText(declared[name]);
    if (value === null) throw new Error(`cal harness: wrangler.test.toml has no string var ${name}`);
    vars[name] = value;
  }
  return vars;
}

export async function bootCal() {
  const toml = asRecord(Bun.TOML.parse(readFileSync(CONFIG, "utf8"))) ?? {};
  const vars = varsOf(toml);
  const doorFetch: typeof fetch = (globalThis as Record<symbol, any>)[DOOR_FETCH];
  if (typeof doorFetch !== "function") throw new Error("cal harness: preload.ts did not capture bun's fetch; run the suite from cal/");
  const scratch = mkdtempSync(join(SCRATCH_ROOT, "cal-workerd-"));
  let workerd: Awaited<ReturnType<typeof startWorkerd>>;
  try {
    const config = await serveConfig(toml, scratch);
    const args = ["serve", config, "--experimental", "-s", "http=127.0.0.1:0", "--data-dir", join(scratch, "data")];
    workerd = await startWorkerd(args, scratch, ["http"]);
  } catch (error) {
    rmSync(scratch, { recursive: true, force: true });
    throw error;
  }
  const door = `http://127.0.0.1:${workerd.ports.get("http")}`;

  const kv = async (method: string, args: unknown[]) => {
    const response = await doorFetch(`${door}/kv/${method}`, { method: "POST", body: JSON.stringify(args) });
    if (!response.ok) throw new Error(`cal harness: KV ${method} answered ${response.status}: ${await response.text()}`);
    const { value } = await response.json<{ value: any }>();
    return value;
  };
  const BOOKINGS: KvDoor = {
    get: (key, type) => kv("get", type === undefined ? [key] : [key, type]),
    put: (key, value) => kv("put", [key, value]),
    list: (options) => kv("list", options === undefined ? [] : [options]),
    delete: (key) => kv("delete", [key]),
  };
  const COUNTER: LedgerDoor = {
    idFromName: (name) => name,
    get: (name) => ({
      fetch: (url, init = {}) => {
        const headers = new Headers(init.headers);
        headers.set("x-door-object", name);
        headers.set("x-door-url", url);
        return doorFetch(`${door}/do`, { ...init, headers });
      },
    }),
  };
  const env: CalEnv = { ...vars, BOOKINGS, COUNTER };
  return {
    env,
    // stop() resolves on workerd's exit, after it flushes data/; deleting
    // scratch any sooner let the flush recreate it (gotcha in workerd-boot.ts).
    close: async () => {
      await workerd.stop();
      rmSync(scratch, { recursive: true, force: true });
    },
    // Start a test with an empty pool. Storage is shared across the tests in a
    // file, and a stale pending booking from a prior test would hold a slot or
    // trip generateSlots' daily and weekly limits, so an assertion like "the
    // slot frees up again" would see it suppressed for an unrelated reason.
    // list() answers at most 1000 keys a page, so it follows the cursor, and
    // deletes go 50 at a time: 1000 at once reset the door socket (measured
    // 2026-12-05, ECONNRESET). The ledger is wiped through the test-only route
    // in harness-entry.ts, so it starts unseeded and imports whatever the test
    // put in KV.
    clearBookings: async () => {
      const names: string[] = [];
      let cursor: string | undefined;
      for (let page = 0; ; page++) {
        if (page === CLEAR_PAGES_MAX) throw new Error(`cal harness: BOOKINGS still listing after ${CLEAR_PAGES_MAX} pages`);
        const listed = await env.BOOKINGS.list(cursor === undefined ? {} : { cursor });
        names.push(...listed.keys.map((k) => k.name));
        if (listed.list_complete) break;
        cursor = listed.cursor;
      }
      for (let i = 0; i < names.length; i += CLEAR_DELETES_AT_ONCE) {
        await Promise.all(names.slice(i, i + CLEAR_DELETES_AT_ONCE).map((name) => env.BOOKINGS.delete(name)));
      }
      await env.COUNTER.get(env.COUNTER.idFromName(LEDGER_NAME)).fetch("https://do/__test/clear");
    },
  };
}

// An ExecutionContext for calling `worker.fetch()` directly. The Vitest pool
// supplied createExecutionContext / waitOnExecutionContext; on the host the
// contract is two methods and a list of promises, so it is written out.
const TASKS = Symbol("waitUntil tasks");
interface TestContext extends ExecutionContext {
  [TASKS]: Promise<unknown>[];
}

export function createExecutionContext(): TestContext {
  const tasks: Promise<unknown>[] = [];
  // The two methods cal calls, and nothing else. The runtime declarations'
  // ExecutionContext also declares `exports`, `tracing` and `abort`, none of which any route in
  // cal/src reaches for, so they are left off rather than stubbed to satisfy a
  // type: a partial stand-in installed as a whole one, said once here.
  const ctx = {
    [TASKS]: tasks,
    waitUntil(p: Promise<unknown>) {
      tasks.push(p);
    },
    passThroughOnException() {},
    props: {},
  };
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the partial stand-in the comment above describes, installed as a whole ExecutionContext
  return ctx as unknown as TestContext;
}

// Flush everything the handler deferred (the emails, the cache deletes). A
// rejected task rejects here, the same way the pool's helper surfaced it.
export async function waitOnExecutionContext(ctx: TestContext) {
  await Promise.all(ctx[TASKS]);
}
