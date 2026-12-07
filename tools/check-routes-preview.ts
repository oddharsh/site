#!/usr/bin/env bun
// check-routes-preview.ts — the route oracle's `remote` rows against a preview URL.
//
//   bun run routes:check:remote            # HEAD, once Workers Builds has uploaded it
//   bun run routes:check:remote <sha>      # any pushed commit
//   bun run routes:check:remote --wait 600 # poll up to 600 s for the build (CI)
//
// The rows verify-routes.ts tags `remote` assert what a local Worker cannot
// have: production R2 and KV content, Browser Run, the AadharshBot signing
// secret. Every branch push already runs `versions upload`, which mints a
// preview URL running production's bindings and secrets, so this reads that
// commit's URL from its Workers Builds check run and probes the rows there.
// A preview shares production's stores, and src/worker/lib/preview.ts refuses
// only non-GET methods and a listed set of paths. So the rows whose GET writes
// (`writesOnGet`: /lens/fetch and /lens/shot fill the lens KV cache) stay out.
//
// Until 2026-12-05 this was check-routes-harness.ts --remote: Miniflare with a
// remote-binding proxy, which needed a token that can write and could not
// reach secrets. Same commit (203a187f), both runs: Miniflare passed 4 of the
// 6 remote rows, failing the signing directory (503) and /lens/fetch (502) for
// want of the secret; the preview passed all 6. Since then the 2 lens rows are
// skipped here, so it runs 4. It needs only a GitHub read, no Cloudflare
// credential.
//
// What it cannot see: a commit that is not pushed, or whose build failed. It
// says so and exits 2 rather than probing some other version. CI's
// `routes remote` job (ci.yml) runs it on each pull request with --wait, since
// Workers Builds posts its check run about a minute after the push.
import { spawnSync } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const root = fileURLToPath(new URL("..", import.meta.url));
// The check run Workers Builds posts for the site Worker (cloudflare.config.ts, `name`).
const CHECK_NAME = "Workers Builds: aadhar-sh";

const { values, positionals } = parseArgs({
  options: { wait: { type: "string", default: "0" } },
  allowPositionals: true,
});
const waitSeconds = Number(values.wait);
if (positionals.length > 1 || !Number.isInteger(waitSeconds) || waitSeconds < 0) {
  console.error("usage: routes:check:remote [sha] [--wait <seconds>]");
  process.exit(2);
}

function run(cmd: string, args: string[]): string {
  const out = spawnSync(cmd, args, { cwd: root, encoding: "utf8" });
  if (out.status !== 0) {
    console.error(`routes:check:remote: ${cmd} ${args.join(" ")} failed:\n${out.stderr}`);
    process.exit(2);
  }
  return out.stdout.trim();
}

const sha = run("git", ["rev-parse", "--verify", `${positionals[0] ?? "HEAD"}^{commit}`]);
const checkRuns = `repos/{owner}/{repo}/commits/${sha}/check-runs?check_name=${encodeURIComponent(CHECK_NAME)}`;

// A rerun adds a second check run; any successful one names a version built
// from this commit. jq selects them, so what comes back is plain summary text.
// Poll until one succeeds or the deadline passes (on bd32561a the run appeared
// already complete, 67 s after the commit). A failed run is no reason to stop
// early, since a rerun of it may still be in progress.
const successes = '.check_runs[] | select(.status == "completed" and .conclusion == "success") | .output.summary';
const POLL_MS = 15_000;
const deadline = Date.now() + waitSeconds * 1000;
let summaries = run("gh", ["api", checkRuns, "--jq", successes]);
while (summaries === "" && Date.now() < deadline) {
  console.log(`routes:check:remote: waiting for "${CHECK_NAME}" on ${sha.slice(0, 8)}`);
  await sleep(POLL_MS);
  summaries = run("gh", ["api", checkRuns, "--jq", successes]);
}
const previewUrl = summaries.match(/^Preview URL: (https:\/\/\S+)$/m)?.[1];
if (previewUrl === undefined) {
  console.error(
    `routes:check:remote: no successful "${CHECK_NAME}" check run names a preview URL for ${sha.slice(0, 8)}.\n` +
      "Push the commit and wait for Workers Builds to finish.",
  );
  process.exit(2);
}

console.log(`routes:check:remote: ${sha.slice(0, 8)} is ${previewUrl}`);
const oracle = spawnSync(process.execPath, ["tools/verify-routes.ts", previewUrl], {
  cwd: root,
  stdio: "inherit",
  env: { ...process.env, VERIFY_REMOTE_ONLY: "1" },
});
process.exit(oracle.status ?? 1);
