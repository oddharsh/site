#!/usr/bin/env node
// check-routes-harness.ts — run the route oracle BEFORE the merge.
//
// verify-routes.ts has always needed something already serving: production
// (which means the deploy that broke a route already happened) or a wrangler dev
// somebody remembered to start. Wrangler 4.112+ ships createTestHarness(), which
// boots this repo's Worker in-process on a real loopback port, so the same table
// can gate a PR instead of only auditing a deployment.
//
//   node tools/check-routes-harness.ts   # boot .build/public, sweep (canary-wrangler.ts runs this)
//
// Since 2026-12-04 the CI gate, routes:check, runs the same table in bare
// workerd (check-routes-workerd.ts), and since 2026-12-05 routes:check:remote
// runs the remote rows against a preview URL (check-routes-preview.ts). This
// Miniflare boot stays for the one run that needs it: the candidate wrangler's
// own harness in the canary.
//
// It points at cloudflare.config.ts, NOT the local-dev config (config/dev/), deliberately: that config
// carries `build.command`, so the harness runs build.ts itself and serves the
// minified tree with the /a/<hash8> shell — the bytes a deploy would ship. That
// is also why VERIFY_BUILT=1 is set, which re-arms the build-output rows
// (minified banners, .src twins, the luna.css size ceiling) that verify-routes
// otherwise skips on a local base.
// With --prebuilt, Wrangler loads the specified dry-run bundle instead. CI
// builds it through perf-budget in this same job; standalone runs still build.
//
// What this does NOT prove: local KV/R2/D1 come up EMPTY, so data-backed routes
// answer from their fallback path. Status and content-type are real; a passing
// /images/manifest.json here means the handler works, not that the photos exist.
// Rows tagged `remote` in verify-routes.ts are skipped for that reason;
// routes:check:remote asserts them on a preview URL. The post-deploy
// `node tools/verify-routes.ts` sweep against production stays the check that
// sees real content, and neither one replaces the other.

import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { createTestHarness } from "wrangler";
import { writeCounterConfigFile, writeSiteConfigFile } from "./lib/site-config.ts";

const root = fileURLToPath(new URL("..", import.meta.url));
const { values, positionals } = parseArgs({
  options: { prebuilt: { type: "string" } },
  allowPositionals: true,
});
if (positionals.length > 1 || values.prebuilt === "") {
  console.error("usage: check-routes-harness [config] [--prebuilt <dry-run directory>]");
  process.exit(2);
}

// The default is the site config projected into the legacy shape the harness
// reads (tools/lib/site-config.ts): createTestHarness takes a config PATH or an
// inline legacy object and has no door for cloudflare.config.ts, which replaced
// wrangler.jsonc on 2026-09-28. It takes the credential-free twin, which drops
// the bindings that only exist remotely (REMOTE_ONLY_KEYS, the AI binding).
const [positional] = positionals;
const config = positional || "./" + (await writeSiteConfigFile({ localOnly: true }));

// The site's COUNTER binding names the aadhar-counter Worker (CLAUDE.md,
// Invariants), and workerd refuses to start a Worker whose
// binding names a service nobody defined. So the counter boots beside the site:
// the site stays first, which is the one the harness URL serves.
const server = createTestHarness({
  workers: [{ configPath: config, prebuiltWorkerDir: values.prebuilt }, { configPath: `${root}${await writeCounterConfigFile()}` }],
});

let code = 1;
try {
  const t0 = Date.now();
  const { url } = await server.listen();
  console.log(`harness: ${config} booted in ${Date.now() - t0}ms at ${url}`);

  const childEnv = { ...process.env, VERIFY_BUILT: "1" };

  code = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["tools/verify-routes.ts", String(url).replace(/\/$/, "")], { cwd: root, stdio: "inherit", env: childEnv });
    child.on("error", reject);
    child.on("exit", (status, signal) => resolve(signal ? 1 : (status ?? 1)));
  });
} finally {
  // workerd holds the process open; close() before the exit code is reported.
  await server.close();
}

process.exit(code);
