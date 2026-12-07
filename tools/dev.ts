// dev.ts: `bun run dev`. Local dev in one bare workerd process: the site Worker
// and aadhar-counter, with no wrangler and no `cf dev`.
//
//   bun run dev                                   # http://127.0.0.1:8787, inspector 9229
//   bun run dev -- --port 8790 --inspector-port 9230
//
// It boots the capnp config the test lane boots (lib/workerd-boot.ts writeConfig,
// lib/workerd-serve.ts siteCapnp) with three differences, each one what dev
// needs and a check does not:
//   - The config is config/dev's (devSiteConfig): readable Worker source over
//     the .dev-assets symlink farm (dev-stage.ts), Workers Cache off.
//   - State lives in .wrangler/workerd-dev/data and survives a restart, where
//     the test lane deletes its scratch dir on stop. Delete the dir to reset.
//   - A source edit rebundles the Worker (lib/worker-bundle.ts, unminified) and
//     rewrites the config, and `workerd serve --watch` reloads on its own.
//
// COUNTER binds a class in aadhar-counter. writeConfig loads that Worker beside
// the site in the same process and binds across them as production does, so
// there is no dev registry to share any more (cf#204 no longer applies here).
//
// Bindings with no local simulation in workerd stay unbound: BROWSER, IMAGES
// and AI (remote in production's dev overlay) and the Analytics Engine
// datasets. Routes that need them answer as they do under routes:check. `bun
// run dev:remote` still runs wrangler for those; docs/MAINTENANCE.md (Local
// dev) says why.
//
// Secrets come from .dev.vars at the repo root when it exists, bound as text
// beside the vars, as wrangler dev bound them.
import { existsSync, readFileSync, rmSync, watch } from "node:fs";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs, parseEnv } from "node:util";

import { WORKER_SOURCE } from "../cloudflare.config.ts";
import { FARM, stage, watchClientSources } from "./dev-stage.ts";
import { devSiteConfig, withoutRemoteOnly } from "./lib/site-config.ts";
import { bundleWorker } from "./lib/worker-bundle.ts";
import { startWorkerd, writeConfig } from "./lib/workerd-boot.ts";
import { workerdBin } from "./lib/workerd-serve.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const DIR = resolve(ROOT, ".wrangler", "workerd-dev");
const BUNDLE = join(DIR, "bundle", "index.js");
// Edits arrive as bursts (a save writes, renames and touches), so one rebuild
// waits this long after the last event.
const SETTLE_MS = 100;

const { values: flags } = parseArgs({
  args: process.argv.slice(2),
  options: { port: { type: "string", default: "8787" }, "inspector-port": { type: "string", default: "9229" } },
});

const { links, dirs, skipped } = await stage();
console.log(`dev: ${FARM}/ ready, ${links} links across ${dirs} merged director${dirs === 1 ? "y" : "ies"}`);
for (const path of skipped) console.warn(`dev: left out ${path} (the build derives it; this copy is a local leftover)`);

const devVars = join(ROOT, ".dev.vars");
const secrets = existsSync(devVars) ? parseEnv(readFileSync(devVars, "utf8")) : {};
const configured = withoutRemoteOnly(await devSiteConfig());
const site = { ...configured, vars: { ...(configured.vars as Record<string, unknown>), ...secrets } };

// Bundles the Worker and rewrites the config (which rebundles the counter).
// writeConfig links the bundle to DIR/index.js, so the old link goes first.
async function build(): Promise<string> {
  const started = performance.now();
  await bundleWorker(join(ROOT, WORKER_SOURCE), BUNDLE, { minify: false });
  rmSync(join(DIR, "index.js"), { force: true });
  const capnp = await writeConfig(DIR, ROOT, site, BUNDLE, { seed: false });
  console.log(`dev: built in ${Math.round(performance.now() - started)} ms`);
  return capnp;
}

const capnp = await build();
const workerd = await startWorkerd(
  ["serve", capnp, "--experimental", "--watch", "--socket-addr", `http=127.0.0.1:${flags.port}`, "--inspector-addr", `127.0.0.1:${flags["inspector-port"]}`],
  DIR,
  ["http"],
  workerdBin(),
  undefined,
  "inherit",
);
console.log(`dev: http://127.0.0.1:${workerd.ports.get("http")}  (inspector 127.0.0.1:${flags["inspector-port"]}, state in ${relative(ROOT, DIR)}/data)`);

const clientWatcher = watchClientSources();
let timer: ReturnType<typeof setTimeout> | undefined;
let pending = Promise.resolve();
const sourceWatchers = ["src", "counter/src"].map((dir) =>
  watch(resolve(ROOT, dir), { recursive: true }, (_event, filename) => {
    if (!filename || !/\.(ts|json)$/.test(filename) || filename.startsWith("client/")) return;
    clearTimeout(timer);
    timer = setTimeout(() => {
      pending = pending
        .then(build)
        .then(() => undefined)
        .catch((error: unknown) =>
          console.error(
            `dev: rebuild failed, still serving the last good build: ${error instanceof AggregateError ? error.errors.map(String).join("\n") : String(error)}`,
          ),
        );
    }, SETTLE_MS);
  }),
);

const stop = async (code: number) => {
  clientWatcher.close();
  for (const watcher of sourceWatchers) watcher.close();
  await workerd.stop();
  process.exit(code);
};
for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => void stop(130));
