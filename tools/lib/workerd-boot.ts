// workerd-boot.ts — boot the whole site in bare workerd, with aadhar-counter
// beside it, for the checks that drive it over HTTP.
//
// routes:check, browser:check and act:check booted wrangler's createTestHarness
// (Miniflare) until 2026-12-04, which held them on node (gotcha 38). This boots
// the capnp config lib/workerd-serve.ts writes (siteCapnp), on the workerd binary
// the pinned wrangler resolves. With no bundle given it runs the site config's
// build command first (BUILD_COMMAND, as the projection's build.command), which restages
// .build/public and bundles the Worker (tools/build.ts step 9), so a standalone
// run serves what a deploy would ship. wrangler's dry run did this until
// 2026-12-07; with noBundle it copied step 9's file byte for byte.
//
// `root` boots another checkout (paint:diff and parity:diff boot the merge base
// beside HEAD). This file runs from HEAD, but it reads that checkout's own site
// config, build, owner configs and pinned workerd, so each side is built and
// served by its own code, as tools/paint-serve.ts arranged until 2026-12-04.
//
// bootWorker boots any wrangler-shaped config the same way: the contract tests
// that probe workerd itself (encodeBody, the census ids, sig2, every cron)
// write a fixture Worker and its config, and booted them through wrangler's
// createTestHarness until 2026-12-05. Its main is bundled the way step 9
// bundles the site (lib/worker-bundle.ts), where wrangler's esbuild did it
// until 2026-12-07.
import { spawn, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { asNumber, asRecord, asText } from "../../src/worker/lib/parse.ts";
import { bundleWorker } from "./worker-bundle.ts";
import { crossScriptBindings, siteCapnp, workerdBin } from "./workerd-serve.ts";
import type { Owner } from "./workerd-serve.ts";
import type * as SiteConfig from "./site-config.ts";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
// Port 9 is discard, which nothing here listens on, so a fetch sent there is refused at once.
export const DEAD_PROXY = "http://127.0.0.1:9";
const LISTEN_MS = 60_000;
const EXIT_MS = 10_000;
// bootWorker's whole boot, bundle and listen together. It sits under the suite's
// --timeout=120000 so a slow boot fails here and kills its child, rather than
// bun abandoning the test with workerd still running.
const WORKER_BOOT_MS = 90_000;
// The site's build command, which runs every build step and so takes longer
// than a boot.
const BUILD_MS = 600_000;

// The directory of each Worker the site binds a class in, by its name.
const OWNER_DIRS: ReadonlyMap<string, string> = new Map([["aadhar-counter", "counter"]]);

export type SiteBoot = { url: string; seed: string | null; pid: number; stop(): Promise<void> };

/**
 * Boots the site, or with `bundle` a directory holding an index.js already built (perf-budget's
 * Build Output bundle, .cloudflare/output/v1/workers/default/bundle, or an absolute path). `seed` adds the D1 seeder socket that
 * d1Seeder() talks to. `secrets` binds as text beside the config's vars, the way
 * production binds a secret. `proxy` is startWorkerd's.
 */
export async function bootSite(opts: { root?: string; bundle?: string; seed: boolean; secrets?: Record<string, string>; proxy?: string }): Promise<SiteBoot> {
  const root = opts.root ?? ROOT;
  const scratch = mkdtempSync(join(tmpdir(), "workerd-site-"));
  try {
    const config: typeof SiteConfig = await import(join(root, "tools/lib/site-config.ts"));
    const configured = config.withoutRemoteOnly(await config.siteConfig());
    const bundleDir = opts.bundle === undefined ? buildSite(root, configured, join(scratch, "bundle")) : resolve(root, opts.bundle);
    const site = opts.secrets === undefined ? configured : { ...configured, vars: { ...asRecord(configured.vars), ...opts.secrets } };
    const capnp = await writeConfig(scratch, root, site, join(bundleDir, "index.js"), { seed: opts.seed });
    const sockets = opts.seed ? ["http", "seed"] : ["http"];
    const workerd = await startWorkerd(["serve", capnp, "--experimental"], scratch, sockets, workerdBin(root), undefined, undefined, opts.proxy);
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
 * absolute, with `main` bundled as step 9 bundles the site.
 * `trigger` adds the socket scheduled() goes through. `proxy` is startWorkerd's.
 *
 * Requests go through node:http rather than the global fetch, which the contract
 * suite replaces with a tripwire that refuses every URL (tools/lib/no-network.ts);
 * Miniflare's dispatch went around it through undici. Each one is held to this
 * boot's own loopback sockets, so nothing here can leave the machine.
 */
export async function bootWorker(opts: { config: Record<string, unknown>; trigger: boolean; proxy?: string }): Promise<WorkerBoot> {
  const scratch = mkdtempSync(join(tmpdir(), "workerd-worker-"));
  const deadline = Date.now() + WORKER_BOOT_MS;
  const left = () => Math.max(1, deadline - Date.now());
  try {
    const main = asText(opts.config.main);
    if (main === null) throw new Error("workerd-boot: bootWorker's config names no main");
    const bundle = join(scratch, "bundle", "index.js");
    await bundleWorker(main, bundle);
    const capnp = await writeConfig(scratch, ROOT, opts.config, bundle, { seed: false, trigger: opts.trigger });
    const sockets = opts.trigger ? ["http", "trigger"] : ["http"];
    const workerd = await startWorkerd(["serve", capnp, "--experimental"], scratch, sockets, workerdBin(), left(), undefined, opts.proxy);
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

// Runs `root`'s build command, the step a deploy runs first, and copies the
// Worker bundle it writes into `outdir`, the bytes a deploy uploads. The copy
// keeps a later rebuild of `root` from changing what this boot serves.
function buildSite(root: string, site: Record<string, unknown>, outdir: string): string {
  const command = asText(asRecord(site.build)?.command);
  if (command === null) throw new Error(`workerd-boot: ${root}'s site config has no build command`);
  // Without noBundle, main is source the build leaves for wrangler to bundle,
  // and serving it would skip that step.
  if (site.no_bundle !== true) throw new Error(`workerd-boot: ${root}'s site config does not set noBundle, so its build writes no bundle to serve`);
  const run = spawnSync("sh", ["-c", command], { cwd: root, encoding: "utf8", maxBuffer: 1 << 28, timeout: BUILD_MS });
  const main = resolve(root, asText(site.main, "?"));
  if (run.status !== 0 || !existsSync(main)) {
    const why = run.error ? run.error.message : `exited ${run.status}`;
    throw new Error(`workerd-boot: \`${command}\` in ${root} ${why}: ${(run.stderr || run.stdout).slice(-2000)}`);
  }
  if (basename(main) !== "index.js") throw new Error(`workerd-boot: the site bundle ${main} is not named index.js, which the capnp config loads`);
  mkdirSync(outdir, { recursive: true });
  copyFileSync(main, join(outdir, "index.js"));
  if (existsSync(`${main}.map`)) copyFileSync(`${main}.map`, join(outdir, "index.js.map"));
  return outdir;
}

// tools/dev.ts calls this with a `dir` it keeps, so dev state outlives a restart.
export async function writeConfig(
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
    const ownerDir = OWNER_DIRS.get(ownerName);
    if (ownerDir === undefined) throw new Error(`workerd-boot: a script_name binding to ${ownerName}, which OWNER_DIRS does not name`);
    // Keyed on the FILE, like siteWranglerArgs: paint:diff and parity:diff boot
    // a merge base, and one from before 2026-12-07 still has counter/wrangler.jsonc.
    // The projection's `main` is root-relative; the jsonc's is relative to its dir.
    let owner: Record<string, unknown> | null;
    let main: string;
    if (existsSync(join(root, ownerDir, "cloudflare.config.ts"))) {
      const config: typeof SiteConfig = await import(join(root, "tools/lib/site-config.ts"));
      owner = asRecord(await config.counterConfig());
      main = join(root, asText(owner?.main, `${ownerDir}/src/index.ts`));
    } else {
      owner = asRecord(Bun.JSONC.parse(readFileSync(join(root, ownerDir, "wrangler.jsonc"), "utf8")));
      main = join(root, ownerDir, asText(owner?.main, "src/index.ts"));
    }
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

/**
 * Runs workerd with `args` in `cwd` and resolves once every socket in `sockets` listens.
 * The Worker's console.log goes to workerd's stdout, dropped unless `stdout` is "inherit" (tools/dev.ts).
 * `proxy` sends every fetch() that leaves the process there, whatever the shell's own proxy
 * variables say; DEAD_PROXY refuses them all. workerd reads the variables since 1.20261223.1
 * and ignores them for connect() sockets, which no Worker here opens.
 */
export async function startWorkerd(
  args: string[],
  cwd: string,
  sockets: string[],
  bin: string = workerdBin(),
  listenMs: number = LISTEN_MS,
  stdout: "ignore" | "inherit" = "ignore",
  proxy?: string,
): Promise<{ pid: number; ports: Map<string, number>; stop(): Promise<void> }> {
  const child = spawn(resolveNativeWorkerd(bin), [...args, "--control-fd", "3"], {
    cwd,
    env: proxy === undefined ? process.env : proxied(proxy),
    stdio: ["ignore", stdout, "inherit", "pipe"],
  });
  // A caller that dies on an error never calls stop(), and the workerd it leaves
  // holds the inherited stderr open, so a piped run never ends.
  const kill = () => child.kill();
  process.once("exit", kill);
  child.once("exit", () => process.off("exit", kill));
  try {
    if (child.pid === undefined) throw new Error("workerd-boot: workerd spawned without a pid");
    return { pid: child.pid, ports: await listenPorts(child, sockets, listenMs), stop: () => exited(child) };
  } catch (error) {
    await exited(child);
    throw error;
  }
}

// workerd reads either case of each name, so the shell's spellings all go first.
function proxied(proxy: string): NodeJS.ProcessEnv {
  const shell = Object.entries(process.env).filter(([name]) => !/^(https?|no)_proxy$/i.test(name));
  return { ...Object.fromEntries(shell), HTTP_PROXY: proxy, HTTPS_PROXY: proxy };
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
