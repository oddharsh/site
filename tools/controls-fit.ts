#!/usr/bin/env bun
// Refit slowControls in tools/lib/controls.ts from what CI measured, so the
// controls shards split by real times instead of the [1, 2] s default.
//
//   bun run controls:fit             fit, score, and write the table
//   bun run controls:fit --dry-run   fit and score, write nothing
//   bun run controls:fit --runs 9    use the newest 9 complete main pushes
//
// A main push plants every control across its controls (i/n) jobs, and each
// job's log prints a `baseline <s>s <command>` line per check and a
// `CAUGHT <id> (<s>s)` line per control. The newest complete push is held out:
// the rest give each control's median [baseline, planted run], and the table
// is scored by how far apart its split puts the shards under the held-out
// run's own times. It is written only when that gap is no worse than today's.
//
// Before this existed, the browser checks ran on the default for weeks and
// shard 2 ran about 110 s past shard 1 (#2359, 2026-12-19).

import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";

import { CONTROLS, checkCosts, estimate, shard, slowControls } from "./lib/controls.ts";
import type { Control, Timings } from "./lib/controls.ts";

/** An entry is kept when the default misses by this many seconds of shard time. */
export const CUTOFF_S = 5;
const FILE = "tools/lib/controls.ts";
const MARK = "// slowControls: written by `bun run controls:fit`";

/** The per-check baseline and per-control planted-run seconds in one job log. */
export function readLog(text: string): { baselines: [string, number][]; controls: [string, number][] } {
  const baselines: [string, number][] = [];
  const controls: [string, number][] = [];
  for (const raw of text.split("\n")) {
    // A downloaded job log prefixes every line with an ISO timestamp.
    const line = Bun.stripANSI(raw).replace(/^\d{4}-\d\d-\d\dT[\d:.]+Z /, "");
    const b = line.match(/^baseline +([\d.]+)s {2}(.+)$/);
    if (b) baselines.push([b[2], Number(b[1])]);
    const c = line.match(/^(?:CAUGHT|BLIND|WRONG REASON|STALE) +(\S+) \(([\d.]+)s\)/);
    if (c) controls.push([c[1], Number(c[2])]);
  }
  return { baselines, controls };
}

const median = (xs: readonly number[]) => [...xs].sort((a, b) => a - b)[Math.floor((xs.length - 1) / 2)];

/** Each control's median [baseline, planted run] over the logs; a control no log measured is left out. */
export function measure(logs: readonly string[], controls: readonly Control[]): Map<string, [number, number]> {
  const base = new Map<string, number[]>();
  const planted = new Map<string, number[]>();
  for (const log of logs) {
    const { baselines, controls: runs } = readLog(log);
    for (const [check, s] of baselines) base.set(check, [...(base.get(check) ?? []), s]);
    for (const [id, s] of runs) planted.set(id, [...(planted.get(id) ?? []), s]);
  }
  const out = new Map<string, [number, number]>();
  for (const c of controls) {
    const runs = planted.get(c.id);
    if (!runs) continue;
    // A check another job already ran prints no baseline; checkCosts counts it as none.
    out.set(c.id, [median(base.get(c.run.join(" ")) ?? [0]), median(runs)]);
  }
  return out;
}

/** The table: a rounded entry for each measured control whose default misses by `cutoff` seconds or more. */
export function fitTable(measured: ReadonlyMap<string, readonly [number, number]>, controls: readonly Control[], cutoff = CUTOFF_S): Timings {
  const table: Record<string, readonly [number, number]> = {};
  for (const c of controls) {
    const m = measured.get(c.id);
    if (m === undefined) continue;
    const [db, dm] = estimate(c, {});
    if (Math.abs(m[0] - db) + Math.abs(m[1] - dm) / 4 >= cutoff) table[c.id] = [Math.round(m[0]), Math.round(m[1])];
  }
  return table;
}

/** Each shard's seconds under `measured` when `table` picks the split. */
export function shardLoads(controls: readonly Control[], count: number, table: Timings, measured: ReadonlyMap<string, readonly [number, number]>): number[] {
  return Array.from({ length: count }, (_, i) => {
    const costs = checkCosts(shard(controls, i + 1, count, table), (c) => measured.get(c.id) ?? estimate(c, table));
    return [...costs.values()].reduce((sum, s) => sum + s, 0);
  });
}

/** tools/lib/controls.ts with its comment and slowControls table replaced. */
export function splice(source: string, table: Timings, note: string): string {
  const start = source.indexOf(MARK);
  const open = source.indexOf("export const slowControls: Timings = {\n", start);
  const close = source.indexOf("\n};\n", open);
  if (start < 0 || open < 0 || close < 0) throw new Error(`${FILE}: no slowControls block under "${MARK}"; restore the marker line above it`);
  const rows = Object.keys(table)
    .toSorted()
    .map((id) => `  "${id}": [${table[id][0]}, ${table[id][1]}],`);
  const typeLine = "export type Timings = Readonly<Record<string, readonly [baseline: number, mutation: number]>>;\n";
  return `${source.slice(0, start)}${note}${typeLine}export const slowControls: Timings = {\n${rows.join("\n")}${source.slice(close)}`;
}

/** The comment above the table, wrapped at 80 columns. */
export function noteFor(facts: { day: string; fitRuns: number; heldOut: number; loads: readonly number[]; cutoff: number }): string {
  const s = (x: number) => `${Math.round(x)} s`;
  const gap = Math.max(...facts.loads) - Math.min(...facts.loads);
  const text =
    `slowControls: written by \`bun run controls:fit\`, so rerun that rather than editing it. ` +
    `Seconds on a CI runner: the check's unplanted baseline, then the planted run. ` +
    `A control gets an entry where estimate()'s default is off by ${facts.cutoff} s or more once the planted run is divided by the 4 that run at once. ` +
    `Medians of the ${facts.fitRuns} main pushes before run ${facts.heldOut} (${facts.day}); ` +
    `on that run, held out of the fit, the ${facts.loads.length} shards differ by ${s(gap)} (${facts.loads.map(s).join(" against ")}).`;
  const lines: string[] = [];
  let line = "//";
  for (const word of text.split(" ")) {
    if (line.length + 1 + word.length > 80) {
      lines.push(line);
      line = "//";
    }
    line += ` ${word}`;
  }
  lines.push(line);
  return `${lines.join("\n")}\n`;
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const runsArg = args.indexOf("--runs");
  const want = runsArg >= 0 ? Number(args[runsArg + 1]) : 7;
  if (!Number.isInteger(want) || want < 2 || want > 30) {
    console.error(`controls:fit: --runs must be 2 to 30 (1 held out, the rest fitted), got ${args[runsArg + 1]}`);
    process.exit(2);
  }
  const gh = (a: string[]) => execFileSync("gh", a, { encoding: "utf8", maxBuffer: 64 << 20, stdio: ["ignore", "pipe", "pipe"] });

  // Newest first: complete pushes are ones where every controls (i/n) job finished.
  type Job = { id: number; name: string; conclusion: string | null };
  const runs: { id: number; logs: string[]; shards: number }[] = [];
  const recent: number[] = JSON.parse(
    gh(["api", "repos/{owner}/{repo}/actions/workflows/ci.yml/runs?branch=main&event=push&status=completed&per_page=40", "--jq", "[.workflow_runs[].id]"]),
  );
  for (const id of recent) {
    if (runs.length === want) break;
    const jobs: Job[] = JSON.parse(gh(["api", `repos/{owner}/{repo}/actions/runs/${id}/jobs?per_page=100`, "--jq", "[.jobs[] | {id, name, conclusion}]"]));
    const shards = jobs.filter((j) => /^controls \(\d+\/\d+\)$/.test(j.name));
    if (!shards.length || shards.some((j) => j.conclusion !== "success" && j.conclusion !== "failure")) continue;
    // gh refuses a body with terminal escapes unless told; readLog strips them.
    runs.push({
      id,
      shards: shards.length,
      logs: shards.map((j) => gh(["api", "--allow-escape-sequences", `repos/{owner}/{repo}/actions/jobs/${j.id}/logs`])),
    });
  }
  if (runs.length < want) {
    console.error(`controls:fit: found ${runs.length} complete main pushes in the newest ${recent.length}, wanted ${want}; pass a smaller --runs`);
    process.exit(1);
  }

  const [held, ...fitted] = runs;
  const measured = measure(
    fitted.flatMap((r) => r.logs),
    CONTROLS,
  );
  const heldTimes = measure(held.logs, CONTROLS);
  const unmeasured = CONTROLS.filter((c) => !measured.has(c.id)).map((c) => c.id);
  const table = fitTable(measured, CONTROLS);
  const before = shardLoads(CONTROLS, held.shards, slowControls, heldTimes);
  const after = shardLoads(CONTROLS, held.shards, table, heldTimes);
  const spread = (l: number[]) => Math.max(...l) - Math.min(...l);
  const s = (l: number[]) => `${l.map((x) => `${Math.round(x)} s`).join(" / ")}, gap ${Math.round(spread(l))} s`;
  console.log(`controls:fit: fitted on runs ${fitted.map((r) => r.id).join(", ")}; held out ${held.id}`);
  console.log(`  today's table: ${Object.keys(slowControls).length} entries, ${s(before)}`);
  console.log(`  refit table:   ${Object.keys(table).length} entries, ${s(after)}`);
  if (unmeasured.length) console.log(`  no run measured ${unmeasured.join(", ")}; they keep the default`);

  if (spread(after) > spread(before)) {
    console.log(`controls:fit: the refit splits the held-out run worse than today's table; kept today's`);
    process.exit(1);
  }
  if (args.includes("--dry-run")) process.exit(0);
  const day = new Date().toISOString().slice(0, 10);
  const note = noteFor({ day, fitRuns: fitted.length, heldOut: held.id, loads: after, cutoff: CUTOFF_S });
  writeFileSync(FILE, splice(readFileSync(FILE, "utf8"), table, note));
  console.log(`controls:fit: wrote ${FILE}; run \`bun fmt ${FILE}\` and commit it`);
}
