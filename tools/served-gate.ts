#!/usr/bin/env bun
// served-gate.ts: which CI jobs can this commit skip?
//
//   bun run served:gate                    # HEAD against origin/main
//   bun run served:gate HEAD^1             # a pull request's merge commit, as CI runs it
//   bun run served:gate origin/production  # a push to main, as CI runs it
//   PR_TITLE="feat: x" bun run served:gate # with a pull request's type
//   PR_TITLE="feat: x" bun run served:gate <base> --type-skips wire-size
//
// ci.yml's first job. It writes `skip`, the ids of the jobs to skip with a
// comma around each, to GITHUB_OUTPUT. A job skips only when it finds its own
// id there, so a crash here runs everything. The last form asks only what the
// type says about one job, prints the reason and exits 0 when it can skip, 1
// when it can't. The rules are in lib/served-gate.ts.
import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { PROSE_CONTRACTS, plan, runAll, servesLike, typeSkips } from "./lib/served-gate.ts";

const root = fileURLToPath(new URL("..", import.meta.url));
const { values, positionals } = parseArgs({ options: { "type-skips": { type: "string" } }, allowPositionals: true });
const base = positionals[0] ?? "origin/main";
const title = process.env.PR_TITLE ?? "";
const diff = (...flags: string[]) =>
  execFileSync("git", ["diff", "--name-only", "--no-renames", ...flags, base, "HEAD"], { cwd: root, encoding: "utf8" })
    .split("\n")
    .filter(Boolean);

const changed = diff();
const job = values["type-skips"];
if (job !== undefined) {
  const { skip, why } = typeSkips(title, changed);
  console.log(why);
  process.exit(skip.some((s) => s === job) ? 0 : 1);
}

const identical = runAll(changed) === null && (await servesLike(root, base));
const { skip, why } = plan({ changed, edited: diff("--diff-filter=M"), identical, title });
if (skip.includes("validate")) execFileSync("bun", ["test", ...PROSE_CONTRACTS], { cwd: root, stdio: "inherit" });

console.log(`served:gate: ${changed.length} changed file(s) against ${base}: ${why}`);
console.log(`served:gate: skip ${skip.join(", ") || "nothing"}`);
if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `skip=,${skip.join(",")},\n`);
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `Skipping ${skip.join(", ") || "nothing"}: ${why}.\n`);
