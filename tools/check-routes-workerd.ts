#!/usr/bin/env bun
// check-routes-workerd.ts — the route oracle against bare workerd, no Miniflare.
//
//   bun run perf-budget && bun run routes:check:workerd
//
// routes:check boots the Worker through wrangler's createTestHarness, which is
// Miniflare: a Node process that writes workerd's config, shims bindings and
// routes static assets before workerd sees a request. This arm hands the same
// dry-run bundle (.build/.perfbudget/index.js, which perf-budget writes) to
// `workerd serve`, the same binary, and runs verify-routes.ts against it. A row
// that passes there and fails here is something Miniflare does that production
// workerd may not, or a gap in serve; either way nothing else would show it.
//
// What it cannot see: serve boots one Worker and a fixed set of config keys
// (lib/workerd-serve.ts drops the rest and prints them), so a route that needs a
// dropped binding answers from its fallback. GAPS names each row that fails for
// that reason. A failure outside GAPS fails the arm, and so does a GAPS row that
// passes, so a fixed gap gets its entry deleted.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { siteConfig, withoutRemoteOnly } from "./lib/site-config.ts";
import { asNumber, asRecord, asText } from "../src/worker/lib/parse.ts";
import { forWorkerdServe, servableKeys, sortRows, workerdBin } from "./lib/workerd-serve.ts";
import type { Gap, Row } from "./lib/workerd-serve.ts";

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

const { values } = parseArgs({ options: { prebuilt: { type: "string", default: ".build/.perfbudget" } } });
const bundle = `${values.prebuilt}/index.js`;
if (!existsSync(join(root, bundle))) {
  console.error(`routes:check:workerd: no ${bundle}. Run \`bun run perf-budget\` first; it writes the dry-run bundle this serves.`);
  process.exit(2);
}

const bin = workerdBin();
const { config, dropped } = forWorkerdServe(withoutRemoteOnly(await siteConfig()), servableKeys(bin), bundle);
// At the root, beside the other projections, because serve resolves `main` and
// `assets.directory` against the config's own directory.
const configPath = join(root, ".wrangler.workerd.jsonc");
writeFileSync(configPath, JSON.stringify(config, null, 2) + "\n");
console.log(`workerd serve: dropped ${dropped.join(", ")}`);

const scratch = mkdtempSync(join(tmpdir(), "routes-workerd-"));
// fd 3 is --control-fd: serve writes {"event":"listen","socket":"http","port":N}
// there once the socket is bound, so port 0 can't collide with another session.
const server = spawn(bin, ["serve", configPath, "--experimental", "-s", "http=127.0.0.1:0", "--data-dir", join(scratch, "data"), "--control-fd", "3"], {
  cwd: root,
  stdio: ["ignore", "ignore", "inherit", "pipe"],
});

let code = 1;
try {
  const t0 = Date.now();
  const port = await listenPort(server);
  console.log(`workerd serve: booted in ${Date.now() - t0}ms at http://127.0.0.1:${port}`);

  const report = join(scratch, "rows.json");
  spawnSync(process.execPath, ["tools/verify-routes.ts", `http://127.0.0.1:${port}`], {
    cwd: root,
    stdio: "inherit",
    env: { ...process.env, VERIFY_BUILT: "1", VERIFY_REPORT: report },
  });
  if (!existsSync(report)) throw new Error("verify-routes.ts wrote no report, so no row was read");
  // SAFETY: verify-routes.ts wrote this file in the line above, from its own typed rows.
  const rows = JSON.parse(readFileSync(report, "utf8")) as Row[];
  const { known, fresh, stale } = sortRows(rows, GAPS);

  console.log(
    `\nworkerd serve vs the oracle: ${rows.length} rows, ${known.length} known gap(s), ${fresh.length} new failure(s), ${stale.length} stale gap(s).`,
  );
  for (const path of known) console.log(`  gap    ${path}   <- ${GAPS.get(path)?.why}`);
  for (const row of fresh) console.log(`  NEW    ${row.path}   <- fails under workerd serve; Miniflare's routes:check is the control`);
  for (const path of stale) console.log(`  STALE  ${path}   <- declared a gap but did not fail; delete it from GAPS`);
  code = fresh.length === 0 && stale.length === 0 ? 0 : 1;
} finally {
  server.kill();
  rmSync(scratch, { recursive: true, force: true });
}
process.exit(code);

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
