#!/usr/bin/env bun
// Model-checks the coffee booking design with everystate (a TLA+ checker,
// resolved only when this command runs). Exits 0 only when every run comes out as
// expected:
//   - the ledger design (CoffeeLedger.tla) keeps every property,
//   - each planted mutant of it fails the property it targets, which is what
//     shows those properties can fail at all,
//   - the one gap the design keeps (mail at most once) still shows,
//   - and each finding against the pre-ledger design (Coffee.tla) still fails.
//
//   bun run model:check              every run but the two largest
//   bun cal/model/check.ts --full    adds all 8 actors with crashes
// README.md has the measured times.
import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const DIR = import.meta.dir;
// The checker is independent of the deployed Worker and its install.
// Use the running Bun to resolve the exact package, or a supplied offline binary.
const [checker, ...args] = process.env.EVERYSTATE ? [process.env.EVERYSTATE] : [process.execPath, "x", "everystate@0.4.12"];
const FULL = process.argv.includes("--full");

// Each constant as the TLA+ text the .cfg carries.
type Constants = Record<string, string>;
const text = (value: string) => JSON.stringify(value);
const flag = (value: boolean) => (value ? "TRUE" : "FALSE");
const set = (values: string[]) => `{${values.map(text).join(", ")}}`;
type Run = { name: string; spec: string; constants: Constants; invariants: string[]; properties?: string[]; expect: "ok" | "fail"; full?: boolean };

const ALL = ["approve", "approve2", "decline", "resched", "resched2", "cancel", "book2", "book3"];
const SAFETY = ["OneHolderPerSlot", "CapHeld", "NoMixedSignals"];
const ledger = (c: Partial<{ actors: string[]; start: string; limit: number; crashes: boolean; mutant: string }>): Constants => ({
  Actors: set(c.actors ?? ALL),
  Start: text(c.start ?? "pending"),
  DailyLimit: String(c.limit ?? 2),
  Crashes: flag(c.crashes ?? true),
  Mutant: text(c.mutant ?? "none"),
});
const before = (actors: string[], over: Partial<{ crashes: boolean; start: string }> = {}): Constants => ({
  Actors: set(actors),
  Crashes: flag(over.crashes ?? false),
  Start: text(over.start ?? "pending"),
  Cas: flag(false),
  MoveGuard: flag(false),
});

const RUNS: Run[] = [
  // The design. TellsTheTruth needs every mail to arrive, so it runs without crashes.
  {
    name: "ledger: all actors, crashes",
    spec: "CoffeeLedger",
    constants: ledger({}),
    invariants: SAFETY,
    properties: ["ForwardOnly"],
    expect: "ok",
    full: true,
  },
  {
    name: "ledger: all actors, crashes, confirmed",
    spec: "CoffeeLedger",
    constants: ledger({ start: "confirmed" }),
    invariants: SAFETY,
    properties: ["ForwardOnly"],
    expect: "ok",
    full: true,
  },
  {
    name: "ledger: all actors",
    spec: "CoffeeLedger",
    constants: ledger({ crashes: false }),
    invariants: [...SAFETY, "TellsTheTruth"],
    properties: ["ForwardOnly"],
    expect: "ok",
  },
  {
    name: "ledger: all actors, confirmed",
    spec: "CoffeeLedger",
    constants: ledger({ crashes: false, start: "confirmed" }),
    invariants: [...SAFETY, "TellsTheTruth"],
    expect: "ok",
  },
  {
    name: "ledger: cap of 1, two guests",
    spec: "CoffeeLedger",
    constants: ledger({ actors: ["book2", "book3"], start: "declined", limit: 1 }),
    invariants: SAFETY,
    expect: "ok",
  },
  // The gap it keeps: a request cut after its commit sends no mail.
  { name: "ledger gap: invite lost", spec: "CoffeeLedger", constants: ledger({ actors: ["approve"] }), invariants: ["InviteDelivered"], expect: "fail" },
  {
    name: "ledger gap: cancel notice lost",
    spec: "CoffeeLedger",
    constants: ledger({ actors: ["approve", "cancel"] }),
    invariants: ["TellsTheTruth"],
    expect: "fail",
  },
  // Each planted defect fails the property that guards against it.
  {
    name: "mutant split: approve + decline",
    spec: "CoffeeLedger",
    constants: ledger({ actors: ["approve", "decline", "book2"], crashes: false, mutant: "split" }),
    invariants: ["NoMixedSignals"],
    expect: "fail",
  },
  {
    name: "mutant split: reschedule + decline",
    spec: "CoffeeLedger",
    constants: ledger({ actors: ["decline", "resched"], crashes: false, mutant: "split" }),
    invariants: [],
    properties: ["ForwardOnly"],
    expect: "fail",
  },
  {
    name: "mutant capsOutside",
    spec: "CoffeeLedger",
    constants: ledger({ actors: ["book2", "book3"], start: "declined", limit: 1, crashes: false, mutant: "capsOutside" }),
    invariants: ["CapHeld"],
    expect: "fail",
  },
  {
    name: "mutant noLapseCheck",
    spec: "CoffeeLedger",
    constants: ledger({ actors: ["approve", "book2"], crashes: false, mutant: "noLapseCheck" }),
    invariants: ["OneHolderPerSlot"],
    expect: "fail",
  },
  // The findings against the code before the ledger, numbered as in README.md.
  { name: "finding 1: approve + decline", spec: "Coffee", constants: before(["approve", "decline", "book2"]), invariants: ["NoDoubleBooking"], expect: "fail" },
  { name: "finding 2: expiry retry", spec: "Coffee", constants: before(["expire", "book2"], { crashes: true }), invariants: ["NoLeakedClaim"], expect: "fail" },
  {
    name: "finding 3: reschedule + decline",
    spec: "Coffee",
    constants: before(["decline", "resched", "book2", "book3"]),
    invariants: ["TellsTheTruth"],
    expect: "fail",
  },
  {
    name: "finding 4: double reschedule",
    spec: "Coffee",
    constants: before(["resched", "resched2", "book2", "book3"], { start: "confirmed" }),
    invariants: ["LiveOwnsSlot"],
    expect: "fail",
  },
  {
    name: "finding 5: booking cut short",
    spec: "Coffee",
    constants: before(["decline", "book2"], { crashes: true }),
    invariants: ["NoLeakedClaim"],
    expect: "fail",
  },
  { name: "finding 6: approve + expiry", spec: "Coffee", constants: before(["approve", "expire", "book2"]), invariants: ["LiveOwnsSlot"], expect: "fail" },
];

function configFor(run: Run) {
  const lines = ["SPECIFICATION Spec", "CONSTANTS", ...Object.entries(run.constants).map(([k, v]) => `  ${k} = ${v}`)];
  lines.push(`INVARIANTS TypeOK ${run.invariants.join(" ")}`);
  if (run.properties?.length) lines.push(`PROPERTIES ${run.properties.join(" ")}`);
  lines.push("CHECK_DEADLOCK FALSE", "");
  return lines.join("\n");
}

let unexpected = 0;
for (const run of RUNS) {
  if (run.full && !FULL) continue;
  const config = join(tmpdir(), `coffee-model-${process.pid}.cfg`);
  writeFileSync(config, configFor(run));
  const t0 = performance.now();
  const child = spawnSync(checker, [...args, "-json", "-workers", "auto", "-config", config, join(DIR, `${run.spec}.tla`)], { encoding: "utf8" });
  if (child.error || !child.stdout.trim()) {
    console.error(`check: ${[checker, ...args].join(" ")} failed: ${child.error?.message ?? (child.stderr.trim() || child.signal || child.status)}`);
    process.exit(2);
  }
  const result = JSON.parse(child.stdout.trim().split("\n").at(-1) ?? "{}");
  // A parse or config error has no trace and is never an expected outcome.
  if (result.status !== "ok" && !result.trace) {
    console.error(`${run.name}: everystate answered ${result.status}\n${child.stdout.slice(-800)}`);
    process.exit(1);
  }
  const got = result.status === "ok" ? "ok" : "fail";
  if (got !== run.expect) unexpected += 1;
  const ms = Math.round(performance.now() - t0);
  const verdict = got === run.expect ? "as expected" : `UNEXPECTED, wanted ${run.expect}`;
  console.log(
    `${run.name.padEnd(40)} ${got.padEnd(4)} ${verdict.padEnd(24)} ${String(result.distinct).padStart(9)} states ${String(ms).padStart(6)} ms ${result.name ?? ""}`,
  );
}
process.exit(unexpected ? 1 : 0);
