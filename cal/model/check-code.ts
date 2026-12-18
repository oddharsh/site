#!/usr/bin/env bun
// Model-checks the real cal/src/ledger.ts with TLA-ts, which transpiles
// ledger.tla.ts and the code it imports to TLA+ (resolved only when this
// command runs). Exits 0 only when every run comes out as expected:
//   - each config of the real code keeps every invariant, in a search that
//     finishes,
//   - and each planted mutant of ledger.ts fails the invariant it targets,
//     which is what shows those invariants can fail in that config.
//
//   bun run model:check:code
// README.md, "Model of the code", has the bounds and the measured times.
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const DIR = import.meta.dir;
const LEDGER = join(DIR, "../src/ledger.ts");
// Use the running Bun to resolve the exact package, or a supplied offline binary.
const [checker, ...args] = process.env.TLA_TS ? [process.env.TLA_TS] : [process.execPath, "x", "tla@0.0.21"];

const model = readFileSync(join(DIR, "ledger.tla.ts"), "utf8");
const source = readFileSync(LEDGER, "utf8");

const slots = (x: [number, number], y: [number, number]) => {
  const slot = ([day, hour]: [number, number]) => `{ start: ${day} * DAY + ${hour} * HOUR, end: ${day} * DAY + ${hour + 0.5} * HOUR }`;
  return `const SLOTS = { x: ${slot(x)}, y: ${slot(y)} };`;
};
// Each config leaves one guard as the only thing protecting its invariant, so
// the mutant that removes that guard has to fail there.
const CONFIGS = {
  // x and y overlap on day 1, and the caps allow both.
  overlap: { limits: "const LIMITS = { daily: 2, weekly: 2 };", slots: slots([1, 10], [1, 10.25]) },
  // Two free slots on day 1 against a daily cap of 1.
  day: { limits: "const LIMITS = { daily: 1, weekly: 2 };", slots: slots([1, 10], [1, 14]) },
  // One slot on day 1 and one on day 2 against a weekly cap of 1.
  week: { limits: "const LIMITS = { daily: 2, weekly: 1 };", slots: slots([1, 10], [2, 10]) },
  // No cap or overlap refuses a second booking, so book() reaches its sweep
  // while the first booking still holds.
  sweep: { limits: "const LIMITS = { daily: 2, weekly: 2 };", slots: slots([1, 10], [2, 10]) },
};

const MUTANTS: Record<string, [string, string]> = {
  "no-overlap-check": ['    if (other.start < slot.end && other.end > slot.start) return "taken";\n', ""],
  "no-day-count": ["    if (other.day === slot.day) day += 1;\n", ""],
  "no-week-count": ["    if (other.week === slot.week) week += 1;\n", ""],
  "sweep-ignores-retention": ["if (old.updated + RETAIN_MS < now)", "if (old.updated < now)"],
};

type Run = { config: keyof typeof CONFIGS; mutant?: keyof typeof MUTANTS; expect: "pass" | "oneHolderPerSlot" | "capsHeld" | "confirmedKept" | "forwardOnly" };
const RUNS: Run[] = [
  { config: "overlap", expect: "pass" },
  { config: "day", expect: "pass" },
  { config: "week", expect: "pass" },
  { config: "sweep", expect: "pass" },
  { config: "overlap", mutant: "no-overlap-check", expect: "oneHolderPerSlot" },
  { config: "day", mutant: "no-day-count", expect: "capsHeld" },
  { config: "week", mutant: "no-week-count", expect: "capsHeld" },
  { config: "sweep", mutant: "sweep-ignores-retention", expect: "confirmedKept" },
];

// Swap a line the copy must contain exactly once, so an edit to ledger.tla.ts
// or ledger.ts that moves it fails here rather than checking the wrong thing.
const swap = (text: string, from: string, to: string, what: string) => {
  const at = text.indexOf(from);
  if (at < 0 || text.indexOf(from, at + 1) >= 0)
    throw new Error(`check-code: ${what} must appear exactly once; found ${at < 0 ? "none" : "several"}. Update check-code.ts to match.`);
  return text.replace(from, to);
};

const work = mkdtempSync(join(tmpdir(), "ledger-tla-"));
let failed = 0;
for (const run of RUNS) {
  const name = `${run.config}${run.mutant ? ` with ${run.mutant}` : ""}`;
  let target = LEDGER;
  if (run.mutant) {
    const [from, to] = MUTANTS[run.mutant];
    target = join(work, `ledger-${run.mutant}.ts`);
    writeFileSync(target, swap(source, from, to, `mutant ${run.mutant}'s line in ledger.ts`));
  }
  const config = CONFIGS[run.config];
  let copy = swap(model, '"../src/ledger.ts"', JSON.stringify(target), "the ledger import in ledger.tla.ts");
  copy = swap(copy, "const LIMITS = { daily: 2, weekly: 2 };", config.limits, "the LIMITS line in ledger.tla.ts");
  copy = swap(copy, slots([1, 10], [2, 10]), config.slots, "the SLOTS line in ledger.tla.ts");
  const file = join(work, `${run.config}-${run.mutant ?? "real"}.tla.ts`);
  writeFileSync(file, copy);

  const started = performance.now();
  const result = spawnSync(checker, [...args, file, "-noTE", "-workers", "4"], { encoding: "utf8" });
  const seconds = ((performance.now() - started) / 1000).toFixed(1);
  const out = result.stdout + result.stderr;
  const violated = out.match(/Invariant (\w+) is violated/)?.[1];
  const finished = /distinct states found, 0 states left on queue/.test(out);
  const got = result.status === 0 && finished ? "pass" : (violated ?? `exit ${result.status}`);
  const states = out
    .match(/([\d,]+) distinct states found/g)
    ?.at(-1)
    ?.split(" ")[0];
  const ok = got === run.expect;
  if (!ok) failed += 1;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}: expected ${run.expect}, got ${got} (${states ?? "?"} distinct states, ${seconds} s)`);
  if (!ok) console.log(out.split("\n").slice(-40).join("\n"));
}
console.log(failed ? `${failed} of ${RUNS.length} runs came out unexpected; the models are in ${work}` : `all ${RUNS.length} runs came out as expected`);
process.exit(failed ? 1 : 0);
