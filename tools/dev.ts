#!/usr/bin/env bun
// dev.ts: `bun run dev`. Single-process, multi-worker local dev on bare workerd.
//
//   bun run dev                 # stage the farm, bundle site + counter, boot workerd on 127.0.0.1:8787
//   bun run dev -- --port 8790  # choose port (0 picks a free ephemeral port)
//   bun run dev -- --no-watch   # boot without source watchers
//
// ONE PROCESS, TWO WORKERS, ZERO WRANGLER, ZERO NODE.
// Reads `config/dev/` via tools/lib/site-config.ts (`devSiteConfig()`), merges
// local secrets from `.dev.vars`, bundles `src/worker/index.ts` and
// `counter/src/index.ts` with `Bun.build` (~40 ms), and boots both Workers
// together in ONE native `workerd serve` `.capnp` config (via siteCapnp in
// tools/lib/workerd-serve.ts) with persistent local storage under
// `.wrangler/state/workerd-dev/`. COUNTER (Durable Object) is connected in-process
// from millisecond 0 — no dev registry, no `cf dev`, no `wrangler dev`, no Node.
import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, watch, writeFileSync } from "node:fs";
import type { FSWatcher } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { asRecord, asText } from "../src/worker/lib/parse.ts";
import { FARM, stage, watchClientSources } from "./dev-stage.ts";
import { devSiteConfig, withoutRemoteOnly } from "./lib/site-config.ts";
import { resolveNativeWorkerd } from "./lib/workerd-boot.ts";
import { crossScriptBindings, siteCapnp, workerdBin } from "./lib/workerd-serve.ts";
import type { Owner } from "./lib/workerd-serve.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const OWNER_CONFIGS: ReadonlyMap<string, string> = new Map([["aadhar-counter", "counter/wrangler.jsonc"]]);
const WORKER_WATCH_DIRS = ["src/worker", "cal/src", "serendipity", "counter/src"];

/** Parses Wrangler-style `.dev.vars` (`KEY=VALUE`, optional quotes, `#` comments). */
export function parseDevVars(text: string): Record<string, string> {
  const vars: Record<string, string> = {};
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    vars[key] = val;
  }
  return vars;
}

async function bundleTo(entry: string, outFile: string): Promise<void> {
  const built = await Bun.build({
    entrypoints: [entry],
    target: "browser",
    format: "esm",
    external: ["cloudflare:*", "node:*"],
    conditions: ["workerd", "worker", "browser"],
  });
  if (!built.success) {
    throw new Error(`dev: bundling ${entry} failed:\n${built.logs.map((l) => l.message).join("\n")}`);
  }
  mkdirSync(dirname(outFile), { recursive: true });
  writeFileSync(outFile, await built.outputs[0].text());
}

/** Builds the multi-worker bundle + capnp config for local dev in `workDir`. */
export async function prepareDevWorkerd(opts: { workDir: string; dataDir: string; assetsDir: string }): Promise<{ capnp: string; workers: string[] }> {
  mkdirSync(opts.workDir, { recursive: true });
  for (const sub of ["cache", "kv/blobs", "d1", "r2", "workflows"]) mkdirSync(join(opts.dataDir, sub), { recursive: true });

  const base = withoutRemoteOnly(await devSiteConfig());
  const devVarsPath = join(ROOT, ".dev.vars");
  const secretVars = existsSync(devVarsPath) ? parseDevVars(readFileSync(devVarsPath, "utf8")) : {};
  const site: Record<string, unknown> = {
    ...base,
    vars: { ...asRecord(base.vars), ...secretVars },
  };

  const mainPath = resolve(ROOT, asText(site.main, "src/worker/index.ts"));
  await bundleTo(mainPath, join(opts.workDir, "index.js"));

  const bindings = crossScriptBindings(site);
  const owners: Owner[] = [];
  for (const ownerName of new Set(bindings.map((b) => b.owner))) {
    const configFile = OWNER_CONFIGS.get(ownerName);
    if (configFile === undefined) throw new Error(`dev: unknown script_name owner ${ownerName}`);
    const owner = asRecord(Bun.JSONC.parse(readFileSync(join(ROOT, configFile), "utf8")));
    const ownerMain = join(ROOT, configFile, "..", asText(owner?.main, "src/index.ts"));
    const module = `${ownerName}.js`;
    await bundleTo(ownerMain, join(opts.workDir, module));
    mkdirSync(join(opts.dataDir, ownerName), { recursive: true });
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

  const readAsset = (file: string) => {
    const path = join(opts.assetsDir, file);
    return existsSync(path) ? readFileSync(path, "utf8") : null;
  };
  const capnp = join(opts.workDir, "config.capnp");
  writeFileSync(
    capnp,
    siteCapnp(site, {
      siteModule: "index.js",
      owners,
      data: opts.dataDir,
      assets: {
        path: opts.assetsDir,
        headers: readAsset("_headers"),
        redirects: readAsset("_redirects"),
        ignore: readAsset(".assetsignore"),
      },
      seed: false,
    }),
  );
  return { capnp, workers: ["site", ...owners.map((o) => o.name)] };
}

async function stopChild(child: ChildProcess | null): Promise<void> {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  await new Promise<void>((done) => {
    const timer = setTimeout(() => child.kill("SIGKILL"), 5_000);
    child.once("exit", () => {
      clearTimeout(timer);
      done();
    });
    child.kill("SIGTERM");
  });
}

async function main() {
  const { values } = parseArgs({
    options: {
      port: { type: "string", short: "p", default: "8787" },
      ip: { type: "string", default: "127.0.0.1" },
      "inspector-port": { type: "string" },
      "data-dir": { type: "string", default: ".wrangler/state/workerd-dev" },
      "no-watch": { type: "boolean", default: false },
    },
    allowPositionals: true,
  });

  const ip = values.ip;
  const requestedPort = Number.parseInt(values.port, 10);
  if (Number.isNaN(requestedPort) || requestedPort < 0) throw new Error(`dev: invalid --port ${values.port}`);
  const inspectorPort = values["inspector-port"] ? Number.parseInt(values["inspector-port"], 10) : undefined;
  const workDir = resolve(ROOT, ".wrangler", "workerd-dev");
  const dataDir = resolve(ROOT, values["data-dir"]);
  const assetsDir = resolve(ROOT, FARM);

  // Stage the merged dev symlink farm before booting workerd.
  const { links, dirs, skipped } = await stage();
  console.log(`dev: ${FARM}/ ready, ${links} links across ${dirs} merged director${dirs === 1 ? "y" : "ies"}`);
  for (const path of skipped) console.warn(`dev: left out ${path} (the build derives it; this copy is a local leftover)`);

  const clientWatcher = values["no-watch"] ? null : watchClientSources();
  const watchers: FSWatcher[] = [];
  let child: ChildProcess | null = null;
  let shuttingDown = false;
  let livePort = requestedPort;

  const boot = async (reason: string) => {
    const t0 = performance.now();
    const { capnp, workers } = await prepareDevWorkerd({ workDir, dataDir, assetsDir });
    await stopChild(child);
    const started = await startDevWorkerd(capnp, workDir, ip, livePort, inspectorPort);
    child = started.child;
    livePort = started.port;
    console.log(`dev: ${reason} -> http://${ip}:${livePort} (${workers.join(" + ")} in one workerd, ${Math.round(performance.now() - t0)} ms)`);
    child.once("exit", (code) => {
      if (!shuttingDown) {
        console.error(`dev: workerd exited (${code})`);
        process.exit(code ?? 1);
      }
    });
  };

  const shutdown = async (code: number) => {
    shuttingDown = true;
    clientWatcher?.close();
    for (const w of watchers) w.close();
    await stopChild(child);
    process.exit(code);
  };
  for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => void shutdown(130));

  await boot("ready");

  if (!values["no-watch"]) {
    let timer: ReturnType<typeof setTimeout> | null = null;
    let rebuilding = false;
    let pending = false;
    const trigger = (changed: string) => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        void (async () => {
          if (rebuilding) {
            pending = true;
            return;
          }
          rebuilding = true;
          try {
            await boot(`reloaded (${changed})`);
          } catch (error) {
            console.error(`dev: rebuild failed: ${(error as Error).message}`);
          } finally {
            rebuilding = false;
            if (pending) {
              pending = false;
              trigger("queued edit");
            }
          }
        })();
      }, 120);
    };
    for (const dir of WORKER_WATCH_DIRS) {
      const full = join(ROOT, dir);
      if (!existsSync(full)) continue;
      watchers.push(
        watch(full, { recursive: true }, (_event, file) => {
          if (!file || file.includes("/tests/") || file.startsWith("tests/")) return;
          trigger(`${dir}/${file}`);
        }),
      );
    }
    const devVars = join(ROOT, ".dev.vars");
    if (existsSync(devVars)) {
      watchers.push(watch(devVars, () => trigger(".dev.vars")));
    }
  }
}

if (import.meta.main) await main();

function startDevWorkerd(capnp: string, workDir: string, ip: string, port: number, inspectorPort?: number): Promise<{ child: ChildProcess; port: number }> {
  const args = ["serve", capnp, "--experimental", "-s", `http=${ip}:${port}`, "--control-fd", "3"];
  if (inspectorPort !== undefined) args.push("--inspector-addr", `${ip}:${inspectorPort}`);
  const child = spawn(resolveNativeWorkerd(workerdBin(ROOT)), args, {
    cwd: workDir,
    stdio: ["ignore", "inherit", "inherit", "pipe"],
  });
  return new Promise((done, fail) => {
    const control = child.stdio[3];
    if (!control) {
      child.kill("SIGTERM");
      fail(new Error("dev: workerd has no control fd"));
      return;
    }
    let buffered = "";
    const onExit = (code: number | null) => fail(new Error(`dev: workerd exited (${code}) before listening`));
    child.once("exit", onExit);
    control.on("data", (chunk: Buffer) => {
      buffered += chunk.toString("utf8");
      for (const line of buffered.split("\n").slice(0, -1)) {
        const event = asRecord(JSON.parse(line));
        if (asText(event?.event) === "listen" && asText(event?.socket) === "http") {
          const bound = Number(event?.port);
          child.off("exit", onExit);
          done({ child, port: bound });
        }
      }
      buffered = buffered.slice(buffered.lastIndexOf("\n") + 1);
    });
  });
}
