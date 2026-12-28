#!/usr/bin/env bun
// bun tools/audit-fix.ts [--check | --write --body <pr.md>]
//
// The transitive security-update lane of deps-pin.yml. tools/bump-deps.ts only
// moves direct exact pins in package.json; transitive advisories inside
// bun.lock or lens-reader/bun.lock (such as semver under sharp or domutils
// under htmlparser2/css-select) stay untouched until a direct parent bumps or
// `bun audit fix` advances the lockfile resolution within existing ranges.
//
// --ignore-scripts ON EVERY INSTALL AND FIX. Like bump-deps.ts, this runs
// before deps-pin.yml mints the App token, so no newly resolved package code
// executes here. Direct package.json manifests are restored after the fix:
// exact pins stay owned by deps:pin alongside docs/DEPENDENCIES.md.

import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import path from "node:path";

const ROOT = path.resolve(import.meta.dirname, "..");
const LOCKFILES = [
  { dir: "", lockfile: "bun.lock" },
  { dir: "lens-reader", lockfile: "lens-reader/bun.lock" },
] as const;

export type AuditUpgrade = { pkg: string; from: string; to: string; lockfile: string };

export type AuditFixSummary = {
  fixedCount: number;
  remainingCount: number;
  upgrades: AuditUpgrade[];
};

/**
 * Parse `bun audit fix` (or `--dry-run`) output into the count of fixed
 * vulnerabilities, remaining vulnerabilities, and non-blocked upgrades.
 *
 * When a dependent's range blocks an upgrade, Bun still prints the `↑ pkg a → b`
 * line under `fixing:` AND again under `blocked by a dependent's range:`, then
 * finishes with `Fixed 0 vulnerabilities`. Counting upgrades only when they are
 * not listed as blocked (and when fixedCount > 0) prevents a blocked advisory
 * from spawning an empty PR loop.
 */
export function parseAuditFixOutput(output: string, lockfile: string): AuditFixSummary {
  const fixedMatch = /(?:Would fix|Fixed)\s+(\d+)\s+vulnerabilit(?:y|ies)/.exec(output);
  const fixedCount = fixedMatch ? Number(fixedMatch[1]) : 0;
  const remainingMatch = /(\d+)\s+vulnerabilit(?:y|ies)\s+remaining/.exec(output);
  const remainingCount = remainingMatch ? Number(remainingMatch[1]) : 0;

  const blocked = new Set<string>();
  const proposed: AuditUpgrade[] = [];
  let inBlocked = false;
  for (const raw of output.split("\n")) {
    const line = raw.trim();
    if (line.startsWith("blocked by")) {
      inBlocked = true;
      continue;
    }
    if (!line) {
      inBlocked = false;
      continue;
    }
    const m = /^↑\s+(\S+)\s+(\S+)\s+→\s+(\S+)$/.exec(line);
    if (!m) continue;
    const key = `${m[1]}@${m[2]}->${m[3]}`;
    if (inBlocked) blocked.add(key);
    else proposed.push({ pkg: m[1], from: m[2], to: m[3], lockfile });
  }
  const upgrades = fixedCount > 0 ? proposed.filter((u) => !blocked.has(`${u.pkg}@${u.from}->${u.to}`)) : [];
  return { fixedCount, remainingCount, upgrades };
}

export function formatAuditPrBody(upgrades: readonly AuditUpgrade[], changedLockfiles: readonly string[], remainingCount: number): string {
  const rows = upgrades.map(
    (u) => `| [\`${u.pkg}\`](https://www.npmjs.com/package/${u.pkg}?activeTab=versions) | ${u.from} | **${u.to}** | \`${u.lockfile}\` |`,
  );
  const lines = [
    "Patches transitive npm security advisories within existing declared ranges via `bun audit fix --ignore-scripts`, respecting `bunfig.toml`'s `minimumReleaseAge`.",
    "",
  ];
  if (rows.length > 0) {
    lines.push("| package | from | to | lockfile |", "|---|--:|--:|---|", ...rows, "");
  } else {
    lines.push(`Updated lockfile(s): ${changedLockfiles.map((f) => `\`${f}\``).join(", ")}.`, "");
  }
  if (remainingCount > 0) {
    lines.push(
      `Note: ${remainingCount} remaining advisory(ies) could not be fixed within current declared ranges and still need a parent bump or override.`,
      "",
    );
  }
  lines.push(
    "Only lockfiles were modified (`--ignore-scripts`, verified with `bun install --frozen-lockfile --ignore-scripts`). Direct `package.json` pins stay owned by `deps:pin`. Nothing from the upgraded packages ran in the job that pushed this branch; `validate` on this PR is the first thing that executes them.",
    "",
    "Reproduce with `bun tools/audit-fix.ts --write`. Opened by `.github/workflows/deps-pin.yml`, because Dependabot cannot open PRs for `bun.lock` v2.",
  );
  return lines.join("\n");
}

function runCmd(bin: string, cmdArgs: string[], cwd: string) {
  const r = spawnSync(bin, cmdArgs, { cwd, encoding: "utf8" });
  return { status: r.status ?? 1, output: `${r.stdout ?? ""}${r.stderr ?? ""}` };
}

function runAuditFix(dir: string, dryRun: boolean) {
  const flags = ["audit", "fix", "--ignore-scripts"];
  if (dryRun) flags.push("--dry-run");
  if (dir) flags.push("--cwd", dir);
  return runCmd(process.execPath, flags, ROOT);
}

function verifyFrozen(dir: string) {
  const flags = ["install", "--frozen-lockfile", "--ignore-scripts"];
  const r = runCmd(process.execPath, flags, path.join(ROOT, dir));
  if (r.status !== 0) {
    throw new Error(`bun ${flags.join(" ")} in ${dir || "."} failed:\n${r.output.trim().split("\n").slice(-15).join("\n")}`);
  }
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const opt = (name: string) => {
    const i = args.indexOf(name);
    return i >= 0 ? args[i + 1] : undefined;
  };
  const CHECK = args.includes("--check");
  const WRITE = args.includes("--write");
  const BODY_OUT = opt("--body");

  if (!CHECK && !WRITE) {
    console.error("usage: bun tools/audit-fix.ts [--check | --write [--body <pr.md>]]");
    process.exit(2);
  }

  const allUpgrades: AuditUpgrade[] = [];
  let totalFixed = 0;
  let totalRemaining = 0;

  for (const { dir, lockfile } of LOCKFILES) {
    const res = runAuditFix(dir, CHECK);
    const parsed = parseAuditFixOutput(res.output, lockfile);
    totalFixed += parsed.fixedCount;
    totalRemaining += parsed.remainingCount;
    allUpgrades.push(...parsed.upgrades);
    console.log(`[${lockfile}] fixed=${parsed.fixedCount} remaining=${parsed.remainingCount}`);
    for (const u of parsed.upgrades) console.log(`  ${u.pkg} ${u.from} -> ${u.to}`);
  }

  if (CHECK) {
    process.exit(totalFixed > 0 ? 0 : 1);
  }

  // Keep direct exact pins untouched: only lockfile resolutions move here.
  runCmd("git", ["checkout", "--", "package.json", "*/package.json"], ROOT);

  const diff = runCmd("git", ["diff", "--name-only", "--", ...LOCKFILES.map((l) => l.lockfile)], ROOT);
  const changedLockfiles = diff.output
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);

  if (changedLockfiles.length === 0) {
    console.log("no lockfile changes after bun audit fix");
    process.exit(0);
  }

  for (const { dir, lockfile } of LOCKFILES) {
    if (changedLockfiles.includes(lockfile)) verifyFrozen(dir);
  }

  if (BODY_OUT) {
    writeFileSync(BODY_OUT, formatAuditPrBody(allUpgrades, changedLockfiles, totalRemaining) + "\n");
  }
  console.log(`wrote audit fix across ${changedLockfiles.join(", ")}: ${allUpgrades.length} upgrade(s)`);
}
