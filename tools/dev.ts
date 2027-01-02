// dev.ts: `bun run dev`. Local dev in one bare workerd process: the site Worker
// and aadhar-counter, with no wrangler and no `cf dev`.
//
//   bun run dev                                   # http://127.0.0.1:8787, inspector 9229
//   bun run dev -- --port 8790 --inspector-port 9230
//   bun run dev -- lens-reader                    # the Reader Worker alone, no assets
//   bun run dev -- lwe-ask                        # the captcha only: no AI or Vectorize here
//
// It boots the capnp config the test lane boots (lib/workerd-boot.ts writeConfig,
// lib/workerd-serve.ts siteCapnp) with three differences, each one what dev
// needs and a check does not:
//   - The config is config/dev's (devSiteConfig): readable Worker source over
//     the .dev-assets symlink farm (dev-stage.ts), Workers Cache off.
//   - State lives in .wrangler/workerd-dev/data and survives a restart, where
//     the test lane deletes its scratch dir on stop. Delete the dir to reset.
//   - A source edit rebundles the Worker (lib/worker-bundle.ts, unminified),
//     rewrites the config and restarts workerd. A restart beat `workerd serve
//     --watch`, measured 2026-12-07 on this tree, 10 runs each: save to new
//     response 718 ms median under --watch; stop, bundle, config, boot and
//     first response 88 ms median by restart (boot alone 54 ms).
//
// COUNTER binds a class in aadhar-counter. writeConfig loads that Worker beside
// the site in the same process and binds across them as production does, so
// there is no dev registry to share any more (cf#204 no longer applies here).
//
// Bindings with no local simulation in workerd stay unbound: BROWSER, IMAGES
// and AI (remote in production's dev overlay) and the Analytics Engine
// datasets. Routes that need them answer as they do under routes:check, and
// routes:check:remote runs them on a branch preview. docs/MAINTENANCE.md
// (Local dev) says what a remote-bindings mode on workerd would take.
//
// Secrets come from .dev.vars at the Worker's root (the repo's, or the named one's)
// when it exists, bound as text beside the vars, as wrangler dev bound them.
import { existsSync, readFileSync, rmSync, watch } from "node:fs";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs, parseEnv } from "node:util";

import { WORKER_SOURCE } from "../cloudflare.config.ts";
import { asText } from "../src/worker/lib/parse.ts";
import { FARM, stage, watchClientSources } from "./dev-stage.ts";
import { ASK_CONFIG_DIR, auxConfig, configVars, devSiteConfig, READER_CONFIG_DIR, withoutRemoteOnly } from "./lib/site-config.ts";
import { bundleWorker } from "./lib/worker-bundle.ts";
import { startWorkerd, writeConfig } from "./lib/workerd-boot.ts";
import { workerdBin } from "./lib/workerd-serve.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
// Edits arrive as bursts (a save writes, renames and touches), so one rebuild
// waits this long after the last event.
const SETTLE_MS = 100;

const { values: flags, positionals } = parseArgs({
  args: process.argv.slice(2),
  allowPositionals: true,
  options: { port: { type: "string", default: "8787" }, "inspector-port": { type: "string", default: "9229" } },
});

const aux = ([READER_CONFIG_DIR, ASK_CONFIG_DIR] as const).find((dir) => dir === positionals[0]);
if (positionals.length > (aux ? 1 : 0)) {
  console.error(`dev: unknown Worker ${positionals.join(" ")}; name none for the site, or ${READER_CONFIG_DIR} or ${ASK_CONFIG_DIR}`);
  process.exit(2);
}
const DIR = resolve(ROOT, ".wrangler", aux ? `workerd-dev-${aux}` : "workerd-dev");
const BUNDLE = join(DIR, "bundle", "index.js");

if (!aux) {
  const { links, dirs, skipped } = await stage();
  console.log(`dev: ${FARM}/ ready, ${links} links across ${dirs} merged director${dirs === 1 ? "y" : "ies"}`);
  for (const path of skipped) console.warn(`dev: left out ${path} (the build derives it; this copy is a local leftover)`);
}

const devVars = join(ROOT, aux ?? "", ".dev.vars");
const secrets = existsSync(devVars) ? parseEnv(readFileSync(devVars, "utf8")) : {};
const configured = withoutRemoteOnly(await (aux ? auxConfig(aux) : devSiteConfig()));
const site = { ...configured, vars: { ...configVars(configured), ...secrets } };

// Bundles the Worker and rewrites the config (which rebundles the counter).
// writeConfig links the bundle to DIR/index.js, so the old link goes first.
async function build(): Promise<string> {
  const started = performance.now();
  await bundleWorker(join(ROOT, aux ? asText(configured.main, "?") : WORKER_SOURCE), BUNDLE, { minify: false });
  rmSync(join(DIR, "index.js"), { force: true });
  const capnp = await writeConfig(DIR, ROOT, site, BUNDLE, { seed: false });
  console.log(`dev: built in ${Math.round(performance.now() - started)} ms`);
  return capnp;
}

const serveArgs = (capnp: string) => [
  "serve",
  capnp,
  "--experimental",
  "--socket-addr",
  `http=127.0.0.1:${flags.port}`,
  "--inspector-addr",
  `127.0.0.1:${flags["inspector-port"]}`,
];
const boot = async (capnp: string) => startWorkerd(serveArgs(capnp), DIR, ["http"], workerdBin(), undefined, "inherit");
let workerd = await boot(await build());
console.log(`dev: http://127.0.0.1:${workerd.ports.get("http")}  (inspector 127.0.0.1:${flags["inspector-port"]}, state in ${relative(ROOT, DIR)}/data)`);

// A failed build throws before the old process stops, so dev keeps serving the
// last good build.
async function rebuild(): Promise<void> {
  const capnp = await build();
  await workerd.stop();
  try {
    workerd = await boot(capnp);
  } catch (error) {
    // workerd's own stderr above says why. The dead process stays in
    // `workerd`; its stop() returns at once on the next save.
    console.error(`dev: workerd did not start on this build, so nothing serves until the next save: ${String(error)}`);
  }
}

const clientWatcher = aux ? null : watchClientSources();
let timer: ReturnType<typeof setTimeout> | undefined;
let pending = Promise.resolve();
const sourceWatchers = (aux ? [`${aux}/src`, "src/worker/lib"] : ["src", "cal/src", "serendipity", "counter/src"]).map((dir) =>
  watch(resolve(ROOT, dir), { recursive: true }, (_event, filename) => {
    if (!filename || !/\.(ts|json)$/.test(filename) || filename.startsWith("client/")) return;
    clearTimeout(timer);
    timer = setTimeout(() => {
      pending = pending
        .then(rebuild)
        .catch((error: unknown) =>
          console.error(
            `dev: rebuild failed, still serving the last good build: ${error instanceof AggregateError ? error.errors.map(String).join("\n") : String(error)}`,
          ),
        );
    }, SETTLE_MS);
  }),
);

const stop = async (code: number) => {
  clientWatcher?.close();
  for (const watcher of sourceWatchers) watcher.close();
  await pending;
  await workerd.stop();
  process.exit(code);
};
for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => void stop(130));
