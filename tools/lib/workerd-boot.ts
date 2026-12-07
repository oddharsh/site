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
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { asNumber, asRecord, asText } from "../../src/worker/lib/parse.ts";
import { crossScriptBindings, siteCapnp, workerdBin } from "./workerd-serve.ts";
import type { Owner } from "./workerd-serve.ts";
import type * as SiteConfig from "./site-config.ts";
import type * as WranglerBin from "./wrangler-bin.ts";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const LISTEN_MS = 30_000;
const EXIT_MS = 10_000;

// The config of each Worker the site binds a class in, by its name.
const OWNER_CONFIGS: ReadonlyMap<string, string> = new Map([["aadhar-counter", "counter/wrangler.jsonc"]]);

export type SiteBoot = { url: string; seed: string | null; stop(): Promise<void> };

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
    const bundleDir = opts.bundle === undefined ? await dryRun(root, config, join(scratch, "dry-run")) : resolve(root, opts.bundle);
    const configured = config.withoutRemoteOnly(await config.siteConfig());
    const site = opts.secrets === undefined ? configured : { ...configured, vars: { ...asRecord(configured.vars), ...opts.secrets } };
    const capnp = await writeConfig(scratch, root, site, join(bundleDir, "index.js"), opts.seed);
    const sockets = opts.seed ? ["http", "seed"] : ["http"];
    const workerd = await startWorkerd(["serve", capnp, "--experimental"], scratch, sockets, workerdBin(root));
    const at = (socket: string) => `http://127.0.0.1:${workerd.ports.get(socket)}`;
    const stop = async () => {
      await workerd.stop();
      rmSync(scratch, { recursive: true, force: true });
    };
    return { url: at("http"), seed: opts.seed ? at("seed") : null, stop };
  } catch (error) {
    rmSync(scratch, { recursive: true, force: true });
    throw error;
  }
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

// wrangler's dry run of the site config, the bytes a deploy uploads; its build
// command restages .build/public first.
async function dryRun(root: string, config: typeof SiteConfig, outdir: string): Promise<string> {
  const wrangler: typeof WranglerBin = await import(join(root, "tools/lib/wrangler-bin.ts"));
  const [cmd, argv] = wrangler.wranglerCommand(await config.siteWranglerArgs(["deploy", "--dry-run", "--outdir", outdir]));
  const run = spawnSync(cmd, argv, { cwd: root, encoding: "utf8", maxBuffer: 1 << 28 });
  if (run.status !== 0 || !existsSync(join(outdir, "index.js"))) {
    throw new Error(`workerd-boot: wrangler's dry run exited ${run.status}: ${(run.stderr || run.stdout).slice(-2000)}`);
  }
  return outdir;
}

async function writeConfig(dir: string, root: string, site: Record<string, unknown>, bundle: string, seed: boolean): Promise<string> {
  const data = join(dir, "data");
  for (const sub of ["cache", "kv/blobs", "d1", "r2"]) mkdirSync(join(data, sub), { recursive: true });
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
    const path = join(root, assetsDir ?? "", file);
    return existsSync(path) ? readFileSync(path, "utf8") : null;
  };
  const assets =
    assetsDir === null ? null : { path: join(root, assetsDir), headers: read("_headers"), redirects: read("_redirects"), ignore: read(".assetsignore") };
  const path = join(dir, "config.capnp");
  writeFileSync(path, siteCapnp(site, { siteModule: "index.js", owners, data, assets, seed }));
  return path;
}

/** Runs workerd with `args` in `cwd` and resolves once every socket in `sockets` listens. */
export async function startWorkerd(
  args: string[],
  cwd: string,
  sockets: string[],
  bin: string = workerdBin(),
): Promise<{ ports: Map<string, number>; stop(): Promise<void> }> {
  const child = spawn(bin, [...args, "--control-fd", "3"], { cwd, stdio: ["ignore", "ignore", "inherit", "pipe"] });
  try {
    return { ports: await listenPorts(child, sockets), stop: () => exited(child) };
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
function listenPorts(child: ReturnType<typeof spawn>, sockets: string[]): Promise<Map<string, number>> {
  const control = child.stdio[3];
  if (!control) throw new Error("workerd-boot: workerd has no control fd");
  return new Promise((resolve, reject) => {
    const ports = new Map<string, number>();
    const timer = setTimeout(() => reject(new Error(`workerd-boot: workerd did not listen within ${LISTEN_MS} ms`)), LISTEN_MS);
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
