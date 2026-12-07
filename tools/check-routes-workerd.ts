#!/usr/bin/env bun
// check-routes-workerd.ts — the route oracle against bare workerd, no Miniflare.
//
//   bun run perf-budget && bun run routes:check:workerd
//
// routes:check boots the Worker through wrangler's createTestHarness, which is
// Miniflare: a Node process that writes workerd's config, shims bindings and
// routes static assets before workerd sees a request. This arm hands the same
// bundle (.cloudflare/output/v1/workers/default/bundle/index.js, which
// perf-budget writes through tools/lib/build-output.ts) to
// `workerd serve`, the same binary, and runs verify-routes.ts against it. A row
// that passes there and fails here is something Miniflare does that production
// workerd may not, or a gap in serve; either way nothing else would show it.
//
// What it cannot see: serve boots one Worker and a fixed set of config keys
// (lib/workerd-serve.ts drops the rest and prints them), so a route that needs a
// dropped binding answers from its fallback. GAPS names each row that fails for
// that reason. A failure outside GAPS fails the arm, and so does a GAPS row that
// passes, so a fixed gap gets its entry deleted.
//
// Every GAPS row today needs a class bound by `script_name`, which serve
// refuses (cloudflare/workerd#9023). The arm reruns those rows on a second boot:
// a capnp config with the site Worker and each owning Worker in one process,
// bound across Workers as production binds them (lib/workerd-serve.ts,
// crossScriptCapnp). Each must pass there. A gap for another reason would fail
// that second boot, and then needs its own way back in.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { siteConfig, withoutRemoteOnly } from "./lib/site-config.ts";
import { asNumber, asRecord, asText } from "../src/worker/lib/parse.ts";
import { crossScriptBindings, crossScriptCapnp, forWorkerdServe, servableKeys, sortRows, workerdBin } from "./lib/workerd-serve.ts";
import type { Gap, Owner, Row } from "./lib/workerd-serve.ts";

const root = fileURLToPath(new URL("..", import.meta.url));

// Rows that fail under serve for a reason this repo can't fix, each with where
// the fix is tracked.
const GAPS: ReadonlyMap<string, Gap> = new Map([
  [
    "/coffee/slots.html",
    { why: "COUNTER binds a class in aadhar-counter (script_name), which serve refuses", link: "https://github.com/oddharsh/site/issues/2041" },
  ],
  ["/coffee/pick", { why: "COUNTER binds a class in aadhar-counter (script_name), which serve refuses", link: "https://github.com/oddharsh/site/issues/2041" }],
]);

// The config of each Worker the site binds a class in, by its name.
const OWNER_CONFIGS: ReadonlyMap<string, string> = new Map([["aadhar-counter", "counter/wrangler.jsonc"]]);

const { values } = parseArgs({ options: { prebuilt: { type: "string", default: ".cloudflare/output/v1/workers/default/bundle" } } });
const bundle = `${values.prebuilt}/index.js`;
if (!existsSync(join(root, bundle))) {
  console.error(`routes:check:workerd: no ${bundle}. Run \`bun run perf-budget\` first; it writes the dry-run bundle this serves.`);
  process.exit(2);
}

const bin = workerdBin();
const site = withoutRemoteOnly(await siteConfig());
const { config, dropped } = forWorkerdServe(site, servableKeys(bin), bundle);
// At the root, beside the other projections, because serve resolves `main` and
// `assets.directory` against the config's own directory.
const configPath = join(root, ".wrangler.workerd.jsonc");
writeFileSync(configPath, JSON.stringify(config, null, 2) + "\n");
console.log(`workerd serve: dropped ${dropped.join(", ")}`);

const scratch = mkdtempSync(join(tmpdir(), "routes-workerd-"));
let code = 1;
try {
  const served = await boot(["serve", configPath, "--experimental", "-s", "http=127.0.0.1:0", "--data-dir", join(scratch, "data")], "workerd serve");
  const rows = (() => {
    try {
      return verify(served.port, "rows.json", null);
    } finally {
      served.child.kill();
    }
  })();
  const { known, fresh, stale } = sortRows(rows, GAPS);

  const capnpPath = await writeCrossScript(join(scratch, "cross-script"));
  const paired = await boot(["serve", capnpPath, "--experimental"], "workerd serve (capnp, cross-Worker)");
  const rerun = (() => {
    try {
      return verify(paired.port, "rerun.json", [...GAPS.keys()]);
    } finally {
      paired.child.kill();
    }
  })();
  const unreached = [...GAPS.keys()].filter((path) => !rerun.some((row) => row.path === path && row.pass));

  console.log(
    `\nworkerd serve vs the oracle: ${rows.length} rows, ${known.length} known gap(s), ${fresh.length} new failure(s), ${stale.length} stale gap(s); ` +
      `${GAPS.size - unreached.length} of ${GAPS.size} gap(s) pass with their owning Workers beside the site.`,
  );
  for (const path of known) console.log(`  gap    ${path}   <- ${GAPS.get(path)?.why}`);
  for (const row of fresh) console.log(`  NEW    ${row.path}   <- fails under workerd serve; Miniflare's routes:check is the control`);
  for (const path of stale) console.log(`  STALE  ${path}   <- declared a gap but did not fail; delete it from GAPS`);
  for (const path of unreached) console.log(`  FAIL   ${path}   <- fails with its owning Workers beside the site, so the gap hides a real failure`);
  code = fresh.length === 0 && stale.length === 0 && unreached.length === 0 ? 0 : 1;
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
process.exit(code);

function verify(port: number, file: string, only: string[] | null): Row[] {
  const report = join(scratch, file);
  const env: Record<string, string | undefined> = { ...process.env, VERIFY_BUILT: "1", VERIFY_REPORT: report };
  if (only !== null) env.VERIFY_ONLY = only.join(",");
  spawnSync(process.execPath, ["tools/verify-routes.ts", `http://127.0.0.1:${port}`], { cwd: root, stdio: "inherit", env });
  if (!existsSync(report)) throw new Error("verify-routes.ts wrote no report, so no row was read");
  // SAFETY: verify-routes.ts wrote this file in the line above, from its own typed rows.
  return JSON.parse(readFileSync(report, "utf8")) as Row[];
}

// Bundles each owning Worker with Bun.build (wrangler would use esbuild; the
// counter is one class and its imports, so the bundler is not the variable here)
// and writes the capnp config beside both modules, since `embed` resolves there.
async function writeCrossScript(dir: string): Promise<string> {
  const data = join(dir, "data");
  for (const sub of ["cache", "kv/blobs"]) mkdirSync(join(data, sub), { recursive: true });
  symlinkSync(join(root, bundle), join(dir, "index.js"));
  const bindings = crossScriptBindings(site);
  const owners: Owner[] = [];
  for (const ownerName of new Set(bindings.map((b) => b.owner))) {
    const configFile = OWNER_CONFIGS.get(ownerName);
    if (configFile === undefined) throw new Error(`routes:check:workerd: a script_name binding to ${ownerName}, which OWNER_CONFIGS does not name`);
    const owner = asRecord(Bun.JSONC.parse(readFileSync(join(root, configFile), "utf8")));
    const main = join(root, configFile, "..", asText(owner?.main, "src/index.ts"));
    const module = `${ownerName}.js`;
    const built = await Bun.build({ entrypoints: [main], target: "browser", format: "esm", external: ["cloudflare:*"] });
    if (!built.success) throw new Error(`routes:check:workerd: bundling ${main} failed: ${built.logs.map((log) => log.message).join("\n")}`);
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
  const path = join(dir, "config.capnp");
  writeFileSync(path, crossScriptCapnp(site, "index.js", owners, data));
  return path;
}

// fd 3 is --control-fd: serve writes {"event":"listen","socket":"http","port":N}
// there once the socket is bound, so port 0 can't collide with another session.
async function boot(args: string[], label: string): Promise<{ child: ReturnType<typeof spawn>; port: number }> {
  const child = spawn(bin, [...args, "--control-fd", "3"], { cwd: root, stdio: ["ignore", "ignore", "inherit", "pipe"] });
  const t0 = Date.now();
  try {
    const port = await listenPort(child);
    console.log(`${label}: booted in ${Date.now() - t0}ms at http://127.0.0.1:${port}`);
    return { child, port };
  } catch (error) {
    child.kill();
    throw error;
  }
}

function listenPort(child: ReturnType<typeof spawn>): Promise<number> {
  const control = child.stdio[3];
  if (!control) throw new Error("workerd serve has no control fd");
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("workerd serve did not listen within 30s")), 30_000);
    child.once("exit", (status) => reject(new Error(`workerd serve exited ${status} before listening`)));
    let buffered = "";
    control.on("data", (chunk: Buffer) => {
      buffered += chunk.toString("utf8");
      for (const line of buffered.split("\n").slice(0, -1)) {
        const event = asRecord(JSON.parse(line));
        const port = asNumber(event?.port);
        if (asText(event?.event) === "listen" && asText(event?.socket) === "http" && port !== null) {
          clearTimeout(timer);
          resolve(port);
        }
      }
      buffered = buffered.slice(buffered.lastIndexOf("\n") + 1);
    });
  });
}
