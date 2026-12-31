#!/usr/bin/env bun
// check-routes-workerd.ts — the route oracle against bare workerd, no Miniflare.
//
//   bun run build && bun run routes:check
//
// It hands the Worker the build wrote (.build/worker/index.js; CI passes the copy
// perf-budget lays out for cf) to `workerd serve`, on the root package's own
// workerd pin, and runs verify-routes.ts against it. The default was cf's copy
// until 2026-12-26, which a plain build doesn't refresh, so an edit could be
// checked against the Worker before it. Until 2026-12-04 routes:check
// booted the Worker through wrangler's createTestHarness instead, which is
// Miniflare: a Node process that writes workerd's config, shims bindings and
// routes static assets before workerd sees a request. Both ran in CI from #2042
// and agreed on every run. routes:check:remote runs the rows this cannot see
// against a preview URL (check-routes-preview.ts).
//
// What it cannot see: serve boots one Worker and a fixed set of config keys
// (lib/workerd-serve.ts drops the rest and prints them), so a route that needs a
// dropped binding answers from its fallback. GAPS names each row that fails for
// that reason. A failure outside GAPS fails the arm, and so does a GAPS row that
// passes, so a fixed gap gets its entry deleted.
//
// Every GAPS row today needs a class bound by `script_name`, which serve
// refuses (cloudflare/workerd#9023). So the arm boots the site a second time,
// as one capnp config with each owning Worker beside it (lib/workerd-boot.ts,
// the boot browser:check and act:check use), and runs every row there. Each
// must pass: that boot is the one with no gaps, and the serve run beside it is
// the reference for what serve itself does with the same config.
//
// Both boots send outside fetches to DEAD_PROXY, so no row can come to depend on
// a host this repo doesn't run, or wait on a slow one. Until 2026-12-26 a run
// opened 20 connections: 16 to cloudflare-dns.com (/agent-ready's DNS queries)
// and 4 to raw.githubusercontent.com (/garage/dyno's history).
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { asList, asRecord, asText } from "../src/worker/lib/parse.ts";
import { siteConfig, withoutRemoteOnly } from "./lib/site-config.ts";
import { DEAD_PROXY, bootSite, startWorkerd } from "./lib/workerd-boot.ts";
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

const { values } = parseArgs({ options: { prebuilt: { type: "string", default: ".build/worker" } } });
if (!existsSync(join(root, values.prebuilt, "index.js"))) {
  console.error(`routes:check: no ${values.prebuilt}/index.js. Run \`bun run build\` first; it writes the Worker this serves.`);
  process.exit(2);
}

const site = withoutRemoteOnly(await siteConfig());
const { config, dropped } = forWorkerdServe(site, servableKeys(workerdBin()), `${values.prebuilt}/index.js`);
// At the root, beside the other projections, because serve resolves `main` and
// `assets.directory` against the config's own directory.
const configPath = join(root, ".wrangler.workerd.jsonc");
writeFileSync(configPath, JSON.stringify(config, null, 2) + "\n");
console.log(`workerd serve: dropped ${dropped.join(", ")}`);

const scratch = mkdtempSync(join(tmpdir(), "routes-workerd-"));
let code = 1;
try {
  const serve = ["serve", configPath, "--experimental", "-s", "http=127.0.0.1:0", "--data-dir", join(scratch, "data")];
  const served = await startWorkerd(serve, root, ["http"], workerdBin(), undefined, undefined, DEAD_PROXY);
  const rows = await (async () => {
    try {
      return verify(`http://127.0.0.1:${served.ports.get("http")}`, "rows.json");
    } finally {
      await served.stop();
    }
  })();
  const { known, fresh, stale } = sortRows(rows, GAPS);

  const whole = await bootSite({ bundle: values.prebuilt, seed: false, proxy: DEAD_PROXY });
  const wholeRows = await (async () => {
    try {
      return verify(whole.url, "whole.json");
    } finally {
      await whole.stop();
    }
  })();
  const broken = wholeRows.filter((row) => !row.pass && !row.flaky);

  console.log(
    `\nworkerd serve vs the oracle: ${rows.length} rows, ${known.length} known gap(s), ${fresh.length} new failure(s), ${stale.length} stale gap(s); ` +
      `the whole site with its owning Workers: ${wholeRows.length - broken.length} of ${wholeRows.length} rows pass.`,
  );
  for (const path of known) console.log(`  gap    ${path}   <- ${GAPS.get(path)?.why}`);
  for (const row of fresh) console.log(`  NEW    ${row.path}   <- fails under workerd serve`);
  for (const path of stale) console.log(`  STALE  ${path}   <- declared a gap but did not fail; delete it from GAPS`);
  for (const row of broken) console.log(`  FAIL   ${row.path}   <- fails on the whole-site boot, which has no gaps`);
  code = fresh.length === 0 && stale.length === 0 && broken.length === 0 ? 0 : 1;
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
process.exit(code);

function verify(base: string, file: string): Row[] {
  const report = join(scratch, file);
  spawnSync(process.execPath, ["tools/verify-routes.ts", base], {
    cwd: root,
    stdio: "inherit",
    env: { ...process.env, VERIFY_BUILT: "1", VERIFY_REPORT: report },
  });
  if (!existsSync(report)) throw new Error("verify-routes.ts wrote no report, so no row was read");
  return asList(JSON.parse(readFileSync(report, "utf8"))).map((item, i) => {
    const row = asRecord(item);
    const path = asText(row?.path);
    const pass = row?.pass;
    const flaky = row?.flaky;
    if (path === null || (pass !== true && pass !== false) || (flaky !== true && flaky !== false))
      throw new Error(`verify-routes.ts report row ${i} must be { path, pass, flaky }, got ${JSON.stringify(item)}`);
    return { path, pass, flaky };
  });
}
