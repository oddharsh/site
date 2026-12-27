#!/usr/bin/env bun
// bun run compat:pin [--write] [--to YYYY-MM-DD] [--json <path>] [--body <path>]
//
// Automated Cloudflare Workers compatibility-date bumper — the compat-date
// companion to deps-pin.yml and bun-pin.yml.
//
// Dependabot cannot bump `compatibilityDate` inside cloudflare.config.ts or
// wrangler.{jsonc,toml}. This script reads the pinned workerd's own
// `compatibilityDate` export (clamped to today UTC), compares it against every
// Worker config declared in tools/lib/compat-date.ts, and with `--write` moves
// lagging configs forward while leaving comments and formatting intact.
//
// Validate on the opened PR (`types:gen`, `typecheck`, `lint`, `routes:check`,
// `cal` harness tests, and the contract suite) is the gate that proves every
// newly-defaulted runtime flag agrees with this repository.

import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { isIsoDate, planCompatDateBump, readAllCompatConfigs, resolveWorkerdCompatDate, rewriteCompatDate } from "./lib/compat-date.ts";

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));

const argv = process.argv.slice(2);
const has = (name: string) => argv.includes(name);
const flag = (name: string): string | null => {
  const i = argv.indexOf(name);
  return i === -1 ? null : (argv[i + 1] ?? null);
};

const write = has("--write");
const toOverride = flag("--to");
const jsonPath = flag("--json");
const bodyPath = flag("--body");

if (toOverride !== null && !isIsoDate(toOverride)) {
  console.error(`compat:pin: invalid --to date ${JSON.stringify(toOverride)} (expected YYYY-MM-DD)`);
  process.exit(2);
}

const resolved = resolveWorkerdCompatDate(ROOT);
const target = toOverride ?? resolved.target;
const entries = readAllCompatConfigs(ROOT);
const plan = planCompatDateBump(entries, target);

console.log(`workerd:   ${resolved.workerdVersion} (exports ${resolved.workerdDate})`);
console.log(`target:    ${plan.target}${toOverride ? " (--to override)" : ""}`);
for (const e of plan.entries) {
  const mark = e.current < plan.target ? `-> ${plan.target}` : "(current)";
  console.log(`  ${e.path.padEnd(36)} ${e.current}  ${mark}`);
}

if (write && plan.updates.length > 0) {
  for (const u of plan.updates) {
    const abs = join(ROOT, u.path);
    const next = rewriteCompatDate(readFileSync(abs, "utf8"), u.format, u.to, u.path);
    writeFileSync(abs, next);
  }
  console.log(`\ncompat:pin: updated ${plan.updates.length} Worker config(s) to ${plan.target}.`);
} else if (plan.updates.length === 0) {
  console.log("\ncompat:pin: all Worker configs are already at or ahead of the target date.");
} else {
  console.log(`\ncompat:pin: ${plan.updates.length} Worker config(s) would move to ${plan.target} (pass --write to apply).`);
}

if (jsonPath) {
  writeFileSync(jsonPath, JSON.stringify({ workerd: resolved, target: plan.target, entries: plan.entries, updates: plan.updates }, null, 2) + "\n");
}

if (bodyPath && plan.updates.length > 0) {
  const rows = plan.updates.map((u) => `| \`${u.path}\` | \`${u.worker}\` | \`${u.from}\` | \`${u.to}\` |`).join("\n");
  const body = [
    `Bumps Cloudflare Workers compatibility dates to \`${plan.target}\` (supported by pinned \`workerd@${resolved.workerdVersion}\`).`,
    "",
    "| config | worker | from | to |",
    "|---|---|---|---|",
    rows,
    "",
    "### Review checklist",
    "- Check [Cloudflare compatibility dates](https://developers.cloudflare.com/workers/configuration/compatibility-dates/) between the old and new dates for newly defaulted flags.",
    "- Confirm `request_signal_passthrough` remains **off** (it would cancel `waitUntil` Resend sends in `cal` and post-202 `webmention` work).",
    "- Drop any explicit `compatibilityFlags` that this date now enables by default, and check whether `workers-runtime*.d.ts` changed.",
    "- Run `bun tools/workerd-zstd-probe.ts`. If `good` is smaller than `none`, this workerd carries cloudflare/workerd#7106 and a runtime dcz tier is possible.",
    "",
    `Reproduce with \`bun run compat:pin -- --write\`. Opened by \`.github/workflows/compat-pin.yml\`.`,
  ].join("\n");
  writeFileSync(bodyPath, body + "\n");
}
