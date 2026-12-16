// workerd-boot.ts — boot the whole site in bare workerd, with aadhar-counter
// beside it, for the checks that drive it over HTTP.
//
// routes:check, browser:check and act:check booted wrangler's createTestHarness
// (Miniflare) until 2026-12-04, which held them on node (gotcha 38). This boots
// the capnp config lib/workerd-serve.ts writes (siteCapnp), on the workerd binary
// the pinned wrangler resolves. With no bundle given it runs wrangler's own dry
// run first, which rebuilds .build/public (wrangler.config.ts, build.command), so
// a standalone run serves what a deploy would ship, as the harness did.
//
// `root` boots another checkout (paint:diff and parity:diff boot the merge base
// beside HEAD). This file runs from HEAD, but it reads that checkout's own site
// config, wrangler, owner configs and pinned workerd, so each side is built and
// served by its own code, as tools/paint-serve.ts arranged until 2026-12-04.
//
// bootWorker boots any wrangler-shaped config the same way: the contract tests
// that probe workerd itself (encodeBody, the census ids, sig2, every cron)
// write a fixture Worker and its config, and booted them through wrangler's
// createTestHarness until 2026-12-05.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { asNumber, asRecord, asText } from "../../src/worker/lib/parse.ts";
import { crossScriptBindings, siteCapnp, workerdBin } from "./workerd-serve.ts";
import type { Owner } from "./workerd-serve.ts";
import type * as SiteConfig from "./site-config.ts";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const LISTEN_MS = 30_000;
const EXIT_MS = 10_000;
// bootWorker's whole boot, dry run and listen together. It sits under the suite's
// --timeout=30000 so a slow boot fails here and kills its child, rather than
// bun abandoning the test with workerd still running.
const WORKER_BOOT_MS = 20_000;

// The config of each Worker the site binds a class in, by its name.
const OWNER_CONFIGS: ReadonlyMap<string, string> = new Map([["aadhar-counter", "counter/wrangler.jsonc"]]);

export type SiteBoot = { url: string; seed: string | null; pid: number; stop(): Promise<void> };

/**
 * Boots the site, or with `bundle` the dry-run directory already built (perf-budget's
 * Build Output bundle, .cloudflare/output/v1/workers/default/bundle, or an absolute path). `seed` adds the D1 seeder socket that
 * d1Seeder() talks to. `secrets` binds as text beside the config's vars, the way
 * production binds a secret.
 */
export async function bootSite(opts: { root?: string; bundle?: string; seed: boolean; secrets?: Record<string, string> }): Promise<SiteBoot> {
  const root = opts.root ?? ROOT;
  const scratch = mkdtempSync(join(tmpdir(), "workerd-site-"));
  try {
    const config: typeof SiteConfig = await import(join(root, "tools/lib/site-config.ts"));
    const bundleDir = opts.bundle === undefined ? await buildSiteBundle(root, join(scratch, "bundle")) : resolve(root, opts.bundle);
    const configured = config.withoutRemoteOnly(await config.siteConfig());
    const site = opts.secrets === undefined ? configured : { ...configured, vars: { ...asRecord(configured.vars), ...opts.secrets } };
    const capnp = await writeConfig(scratch, root, site, join(bundleDir, "index.js"), { seed: opts.seed });
    const sockets = opts.seed ? ["http", "seed"] : ["http"];
    const workerd = await startWorkerd(["serve", capnp, "--experimental"], scratch, sockets, workerdBin(root));
    const at = (socket: string) => `http://127.0.0.1:${workerd.ports.get(socket)}`;
    const stop = async () => {
      await workerd.stop();
      rmSync(scratch, { recursive: true, force: true });
    };
    return { url: at("http"), seed: opts.seed ? at("seed") : null, pid: workerd.pid, stop };
  } catch (error) {
    rmSync(scratch, { recursive: true, force: true });
    throw error;
  }
}

export type WorkerBoot = {
  /** A request to the Worker's http socket, `path` resolved against it. */
  fetch(path: string, init?: { method?: string; body?: Uint8Array | string; headers?: Record<string, string> }): Promise<Response>;
  /** Runs scheduled() once for `cron`, over the trigger socket. */
  scheduled(cron: string): Promise<{ outcome: string; noRetry: boolean }>;
  stop: () => Promise<void>;
};

/**
 * Boots `config`, a wrangler config whose `main` and `assets.directory` are
 * absolute, bundled by wrangler's own dry run as the harness bundled it.
 * `trigger` adds the socket scheduled() goes through.
 *
 * Requests go through node:http rather than the global fetch, which the contract
 * suite replaces with a tripwire that refuses every URL (tools/lib/no-network.ts);
 * Miniflare's dispatch went around it through undici. Each one is held to this
 * boot's own loopback sockets, so nothing here can leave the machine.
 */
export async function bootWorker(opts: { config: Record<string, unknown>; trigger: boolean }): Promise<WorkerBoot> {
  const scratch = mkdtempSync(join(tmpdir(), "workerd-worker-"));
  const deadline = Date.now() + WORKER_BOOT_MS;
  // At least 1 ms: spawnSync reads a timeout of 0 as none at all.
  const left = () => Math.max(1, deadline - Date.now());
  try {
    const main = asText(opts.config.main, "?");
    const out = join(scratch, "bundle");
    const entry = `${basename(main, extname(main))}.js`;
    await bundleEntry(main, out, entry, left());
    const capnp = await writeConfig(scratch, ROOT, opts.config, join(out, entry), { seed: false, trigger: opts.trigger });
    const sockets = opts.trigger ? ["http", "trigger"] : ["http"];
    const workerd = await startWorkerd(["serve", capnp, "--experimental"], scratch, sockets, workerdBin(), left());
    const at = (socket: string) => `http://127.0.0.1:${workerd.ports.get(socket)}`;
    const stop = async () => {
      await workerd.stop();
      rmSync(scratch, { recursive: true, force: true });
    };
    return {
      fetch: (path, init) => loopback(new URL(path, at("http")), init ?? {}),
      async scheduled(cron) {
        if (!opts.trigger) throw new Error("workerd-boot: scheduled() needs bootWorker({ trigger: true })");
        const response = await loopback(new URL(at("trigger")), { method: "POST", body: JSON.stringify({ cron }) });
        if (response.status !== 200) throw new Error(`workerd-boot: the trigger answered ${response.status}: ${await response.text()}`);
        const result = asRecord(await response.json());
        return { outcome: asText(result?.outcome, "?"), noRetry: result?.noRetry === true };
      },
      stop,
    };
  } catch (error) {
    rmSync(scratch, { recursive: true, force: true });
    throw error;
  }
}

// One HTTP/1.1 exchange with a socket on 127.0.0.1, body read whole. Bytes come
// back as sent: node:http decodes no content-encoding.
function loopback(url: URL, init: { method?: string; body?: Uint8Array | string; headers?: Record<string, string> }): Promise<Response> {
  if (url.hostname !== "127.0.0.1") throw new Error(`workerd-boot: ${url.href} is not this boot's loopback socket`);
  return new Promise((resolveResponse, reject) => {
    const req = httpRequest(url, { method: init.method ?? "GET", headers: init.headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("error", reject);
      res.on("end", () => {
        const headers = new Headers();
        for (const [name, value] of Object.entries(res.headers)) {
          for (const one of Array.isArray(value) ? value : [value ?? ""]) headers.append(name, one);
        }
        const status = res.statusCode ?? 0;
        // A null-body status refuses even an empty body.
        const body = [101, 204, 205, 304].includes(status) ? null : Buffer.concat(chunks);
        resolveResponse(new Response(body, { status, headers }));
      });
    });
    req.on("error", reject);
    req.end(init.body);
  });
}

/** The two D1 calls a seed makes, sent to the seeder socket as one batch each. */
export type Statement = { sql: string; params: unknown[]; bind(...values: unknown[]): Statement };
export function d1Seeder(seed: string, binding: string) {
  const statement = (sql: string, params: unknown[]): Statement => ({ sql, params, bind: (...values) => statement(sql, values) });
  return {
    prepare: (sql: string) => statement(sql, []),
    async batch(statements: Statement[]): Promise<void> {
      const body = JSON.stringify({ binding, statements: statements.map((s) => ({ sql: s.sql, params: s.params })) });
      const response = await fetch(seed, { method: "POST", body });
      if (response.status !== 204) throw new Error(`workerd-boot: seeding ${binding} answered ${response.status}: ${await response.text()}`);
    },
  };
}

// Bundle a fixture Worker entry with Bun.build (no Wrangler or Node subprocess).
// Falls back to `bun build` only when imported from a Node host (test:node).
async function bundleEntry(main: string, outdir: string, entry: string, timeoutMs?: number): Promise<string> {
  mkdirSync(outdir, { recursive: true });
  if (process.versions.bun) {
    const built = await Bun.build({
      entrypoints: [main],
      outdir,
      naming: entry,
      target: "browser",
      format: "esm",
      external: ["cloudflare:*", "node:*"],
      conditions: ["workerd", "worker", "browser"],
    });
    if (!built.success || !existsSync(join(outdir, entry))) {
      throw new Error(`workerd-boot: Bun.build failed for ${main}: ${built.logs.map((l) => l.message).join("\n")}`);
    }
    return outdir;
  }
  const run = spawnSync(
    "bun",
    [
      "build",
      main,
      "--outdir",
      outdir,
      "--entry-naming",
      entry,
      "--target",
      "browser",
      "--format",
      "esm",
      "--external",
      "cloudflare:*",
      "--external",
      "node:*",
    ],
    { encoding: "utf8", maxBuffer: 1 << 28, timeout: timeoutMs },
  );
  if (run.status !== 0 || !existsSync(join(outdir, entry))) {
    const why = run.error ? run.error.message : `exited ${run.status}`;
    throw new Error(`workerd-boot: bun build ${why}: ${(run.stderr || run.stdout).slice(-2000)}`);
  }
  return outdir;
}

// Restage .build/public and bundle the site Worker via `bun tools/build.ts`
// (which emits .build/worker/index.js in step 9 without Wrangler or Node).
async function buildSiteBundle(root: string, fallbackOutdir: string): Promise<string> {
  const cmd = process.versions.bun ? process.execPath : "bun";
  const run = spawnSync(cmd, ["tools/build.ts"], { cwd: root, encoding: "utf8", maxBuffer: 1 << 28 });
  if (run.status !== 0) {
    const why = run.error ? run.error.message : `exited ${run.status}`;
    throw new Error(`workerd-boot: bun tools/build.ts ${why}: ${(run.stderr || run.stdout).slice(-2000)}`);
  }
  const builtDir = join(root, ".build", "worker");
  if (existsSync(join(builtDir, "index.js"))) return builtDir;
  // Older checkouts (e.g. paint:diff merge base prior to step 9) only staged .build/src/worker/index.ts.
  return bundleEntry(join(root, ".build", "src", "worker", "index.ts"), fallbackOutdir, "index.js");
}

async function writeConfig(
  dir: string,
  root: string,
  site: Record<string, unknown>,
  bundle: string,
  sockets: { seed: boolean; trigger?: boolean },
): Promise<string> {
  const data = join(dir, "data");
  for (const sub of ["cache", "kv/blobs", "d1", "r2", "workflows"]) mkdirSync(join(data, sub), { recursive: true });
  symlinkSync(bundle, join(dir, "index.js"));
  const bindings = crossScriptBindings(site);
  const owners: Owner[] = [];
  for (const ownerName of new Set(bindings.map((b) => b.owner))) {
    const configFile = OWNER_CONFIGS.get(ownerName);
    if (configFile === undefined) throw new Error(`workerd-boot: a script_name binding to ${ownerName}, which OWNER_CONFIGS does not name`);
    const owner = asRecord(Bun.JSONC.parse(readFileSync(join(root, configFile), "utf8")));
    const main = join(root, configFile, "..", asText(owner?.main, "src/index.ts"));
    const module = `${ownerName}.js`;
    // Bun.build rather than wrangler's esbuild: the counter is one class and its
    // imports, so the bundler is not the variable here.
    const built = await Bun.build({ entrypoints: [main], target: "browser", format: "esm", external: ["cloudflare:*"] });
    if (!built.success) throw new Error(`workerd-boot: bundling ${main} failed: ${built.logs.map((log) => log.message).join("\n")}`);
    writeFileSync(join(dir, module), await built.outputs[0].text());
    mkdirSync(join(data, ownerName), { recursive: true });
    const exportsDecl = asRecord(owner?.exports) ?? {};
    owners.push({
      name: ownerName,
      module,
      compatibilityDate: asText(owner?.compatibility_date, "?"),
      classes: bindings
        .filter((b) => b.owner === ownerName)
        .map((b) => ({ className: b.className, sql: asText(asRecord(exportsDecl[b.className])?.storage) === "sqlite" })),
    });
  }
  const assetsDir = asText(asRecord(site.assets)?.directory);
  const read = (file: string) => {
    const path = resolve(root, assetsDir ?? "", file);
    return existsSync(path) ? readFileSync(path, "utf8") : null;
  };
  const assets =
    assetsDir === null ? null : { path: resolve(root, assetsDir), headers: read("_headers"), redirects: read("_redirects"), ignore: read(".assetsignore") };
  const path = join(dir, "config.capnp");
  writeFileSync(path, siteCapnp(site, { siteModule: "index.js", owners, data, assets, ...sockets }));
  return path;
}

/**
 * Resolves the native platform binary behind a `workerd` package's `bin/workerd`
 * shim. When `workerd`'s postinstall has not hard-linked the native executable
 * over `bin/workerd`, that entry is a Node wrapper using `execFileSync` with
 * `stdio: "inherit"`, which drops fd 3 (`--control-fd=3: Bad file descriptor`).
 * `workerd/lib/main.js` exports the platform binary path directly without
 * spawning the Node shim.
 */
export function resolveNativeWorkerd(bin: string): string {
  try {
    const resolved = realpathSync(bin);
    const pkgDir = dirname(dirname(resolved));
    const pkgJson = join(pkgDir, "package.json");
    const mainJs = join(pkgDir, "lib", "main.js");
    if (!existsSync(pkgJson) || !existsSync(mainJs)) return bin;
    const pkg = asRecord(JSON.parse(readFileSync(pkgJson, "utf8")));
    if (asText(pkg?.name) !== "workerd") return bin;
    const mod = asRecord(createRequire(pkgJson)("./lib/main.js"));
    const native = asText(mod?.default);
    if (native !== null && existsSync(native)) return native;
  } catch {
    // Non-package paths (custom stubs, PATH executables) pass through unchanged.
  }
  return bin;
}

/** Runs workerd with `args` in `cwd` and resolves once every socket in `sockets` listens. */
export async function startWorkerd(
  args: string[],
  cwd: string,
  sockets: string[],
  bin: string = workerdBin(),
  listenMs: number = LISTEN_MS,
): Promise<{ pid: number; ports: Map<string, number>; stop(): Promise<void> }> {
  const child = spawn(resolveNativeWorkerd(bin), [...args, "--control-fd", "3"], { cwd, stdio: ["ignore", "ignore", "inherit", "pipe"] });
  try {
    if (child.pid === undefined) throw new Error("workerd-boot: workerd spawned without a pid");
    return { pid: child.pid, ports: await listenPorts(child, sockets, listenMs), stop: () => exited(child) };
  } catch (error) {
    await exited(child);
    throw error;
  }
}

// Resolves once the child has exited. SIGTERM is a request: workerd flushes its
// data dir on the way out, so a caller that deletes that dir before the exit
// event finds it recreated (data/ alone, measured 2026-12-06: 1 of 4 boots that
// touched storage left one in $TMPDIR). SIGKILL after EXIT_MS bounds the wait.
function exited(child: ReturnType<typeof spawn>): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(() => child.kill("SIGKILL"), EXIT_MS);
    child.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
    child.kill();
  });
}

// fd 3 is --control-fd: workerd writes {"event":"listen","socket":<name>,"port":N}
// once each socket is bound, so port 0 can't collide with another session.
function listenPorts(child: ReturnType<typeof spawn>, sockets: string[], listenMs: number): Promise<Map<string, number>> {
  const control = child.stdio[3];
  if (!control) throw new Error("workerd-boot: workerd has no control fd");
  return new Promise((resolve, reject) => {
    const ports = new Map<string, number>();
    const timer = setTimeout(() => reject(new Error(`workerd-boot: workerd did not listen within ${listenMs} ms`)), listenMs);
    child.once("exit", (status) => reject(new Error(`workerd-boot: workerd exited ${status} before listening`)));
    let buffered = "";
    control.on("data", (chunk: Buffer) => {
      buffered += chunk.toString("utf8");
      for (const line of buffered.split("\n").slice(0, -1)) {
        const event = asRecord(JSON.parse(line));
        const socket = asText(event?.socket);
        const port = asNumber(event?.port);
        if (asText(event?.event) === "listen" && socket !== null && port !== null) ports.set(socket, port);
      }
      buffered = buffered.slice(buffered.lastIndexOf("\n") + 1);
      if (sockets.every((socket) => ports.has(socket))) {
        clearTimeout(timer);
        resolve(ports);
      }
    });
  });
}
