#!/usr/bin/env bun
// agent-text-ablate.ts: does the agent-facing text in this repo change how well
// an agent fixes a real bug? Replays merged fixes against CLAUDE.md variants.
//
//   bun run agent-text:ablate <tasks.json> --dry-run   build the trees, run the grader controls
//   bun run agent-text:ablate <tasks.json>             controls, then agents, grades, judge, report
//
// Ported on 2026-12-04 from the bash harness in
// ~/noodling/agent-text-ablation-2026-12-04/ (run.sh, mkcond.sh, gates.sh,
// grade.sh, rerun.sh, score.ts, audit.ts, judge2.sh), whose 18 Opus runs over
// #2002 and #2006 cut CLAUDE.md from 12,236 B to 1,490 B. That folder holds the
// tasks.json for those runs, and its PREREGISTRATION.md holds the rubric and the
// prune rule this script applies.
//
// The task list stays outside the repo on purpose. Its probes and hidden tests
// are grader-only, and a later fix commit's snapshot would hand them to the
// agent under test if they lived in the tree.
//
// Per task the snapshot is `git archive <fix>^` with the agent text removed
// (CLAUDE.md, AGENTS.md, .claude/skills), so the agent sees no history. Each
// variant adds its text as one commit on that snapshot, and grading diffs
// against that commit's SHA, recorded beside the tree rather than found by
// subject (the bash version picked the first commit subjected "text", which an
// agent's own commit could match).
//
// Each step skips work whose output already exists, so an interrupted run
// resumes. Delete a run's directory under --out to redo it.

import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { cpSync, existsSync, mkdirSync, openSync, closeSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { asList, asNumber, asRecord, asText } from "../src/worker/lib/parse.ts";
import { cloneTree } from "./lib/clone-tree.ts";

const REPO = dirname(dirname(fileURLToPath(import.meta.url)));
const GATES = ["typecheck", "lint", "format:check", "derive:check"] as const;
type Gate = (typeof GATES)[number];
const AGENT_TEXT = ["CLAUDE.md", "AGENTS.md", ".claude/skills"];
const AGENT_TIMEOUT_MS = 3_000_000;
const STEP_TIMEOUT_MS = 1_200_000;
const JUDGE_TIMEOUT_MS = 600_000;
const JUDGE_DIFF_BYTES = 60_000;
const EVAL_IDENTITY = ["-c", "user.name=eval", "-c", "user.email=eval@example.invalid", "-c", "commit.gpgsign=false"];

// ── the task list, parsed once at the boundary ──────────────────────────────

type Kind = "hidden" | "stress";
// guard: the point holds on the unfixed base too, so it guards against breaking
// what works rather than measuring the fix. The base control checks the label.
type Points = { kind: Kind; points: number; guard: boolean };
type Check = { file: string; as: string; points: (Points & { test: string })[] };
type TypeProbe = Points & { bad: string; good: string; as: string };
type GatePoint = Points & { gate: Gate };
export type Task = { id: string; fix: string; prompt: string; checks: Check[]; typeProbes: TypeProbe[]; gatePoints: GatePoint[] };
type Variant = { id: string; claudeMd: string; skills: string | null };
type Spec = { dir: string; model: string; judgeModel: string; replicates: number; judgeRubric: string; variants: Variant[]; tasks: Task[] };

function fail(message: string): never {
  throw new Error(`agent-text-ablate: ${message}`);
}
const str = (o: Record<string, unknown>, key: string, where: string): string => asText(o[key]) ?? fail(`${where}.${key} must be a non-empty string`);
function num(o: Record<string, unknown>, key: string, where: string): number {
  const v = asNumber(o[key]);
  if (v === null || v <= 0) fail(`${where}.${key} must be a positive number`);
  return v;
}
function list(o: Record<string, unknown>, key: string, where: string): Record<string, unknown>[] {
  const v = o[key] ?? [];
  if (!Array.isArray(v)) fail(`${where}.${key} must be a list`);
  return v.map((item, i) => asRecord(item) ?? fail(`${where}.${key}[${i}] must be an object`));
}
const isGate = (name: string): name is Gate => (GATES as readonly string[]).includes(name);
const count = (o: Record<string, unknown>, key: string, where: string): number => asNumber(o[key]) ?? fail(`${where}.${key} must be a finite number`);
function texts(o: Record<string, unknown>, key: string, where: string): string[] {
  const v = o[key];
  if (!Array.isArray(v)) fail(`${where}.${key} must be a list`);
  return v.map((item, i) => asText(item) ?? (item === "" ? "" : fail(`${where}.${key}[${i}] must be a string`)));
}
function points(o: Record<string, unknown>, where: string): Points {
  const kind = o.kind;
  if (kind !== "hidden" && kind !== "stress") fail(`${where}.kind must be "hidden" or "stress"`);
  if (o.guard !== undefined && o.guard !== true && o.guard !== false) fail(`${where}.guard must be true or false`);
  return { kind, points: num(o, "points", where), guard: o.guard === true };
}

export function parseSpec(json: unknown, dir: string): Spec {
  const raw = asRecord(json) ?? fail("the task list must be a JSON object");
  const path = (p: string) => resolve(dir, p);
  const variants = list(raw, "variants", "spec").map((v, i): Variant => {
    const where = `variants[${i}]`;
    return { id: str(v, "id", where), claudeMd: path(str(v, "claudeMd", where)), skills: v.skills === undefined ? null : path(str(v, "skills", where)) };
  });
  const tasks = list(raw, "tasks", "spec").map((t, i): Task => {
    const where = `tasks[${i}]`;
    return {
      id: str(t, "id", where),
      fix: str(t, "fix", where),
      prompt: path(str(t, "prompt", where)),
      checks: list(t, "checks", where).map((c, j) => ({
        file: path(str(c, "file", `${where}.checks[${j}]`)),
        as: str(c, "as", `${where}.checks[${j}]`),
        points: list(c, "points", `${where}.checks[${j}]`).map((p, k) => {
          const w = `${where}.checks[${j}].points[${k}]`;
          return { test: str(p, "test", w), ...points(p, w) };
        }),
      })),
      typeProbes: list(t, "typeProbes", where).map((p, j) => {
        const w = `${where}.typeProbes[${j}]`;
        return { bad: path(str(p, "bad", w)), good: path(str(p, "good", w)), as: str(p, "as", w), ...points(p, w) };
      }),
      gatePoints: list(t, "gatePoints", where).map((p, j) => {
        const w = `${where}.gatePoints[${j}]`;
        const gate = str(p, "gate", w);
        if (!isGate(gate)) fail(`${w}.gate must be one of ${GATES.join(", ")}`);
        return { gate, ...points(p, w) };
      }),
    };
  });
  if (variants.length < 2) fail("an ablation needs at least 2 variants");
  if (tasks.length === 0) fail("the task list names no tasks");
  for (const ids of [variants.map((v) => v.id), tasks.map((t) => t.id)]) {
    if (new Set(ids).size !== ids.length) fail(`ids repeat: ${ids.join(", ")}`);
    for (const id of ids) if (!/^[A-Za-z0-9]+$/.test(id)) fail(`id ${id} must be letters and digits, since run ids join them with "-"`);
  }
  const replicates = num(raw, "replicates", "spec");
  if (!Number.isInteger(replicates) || replicates > 10) fail("replicates must be an integer from 1 to 10");
  return {
    dir,
    model: str(raw, "model", "spec"),
    judgeModel: str(raw, "judgeModel", "spec"),
    replicates,
    judgeRubric: path(str(raw, "judgeRubric", "spec")),
    variants,
    tasks,
  };
}

// ── junit, keyed so a describe block can't stand in for a test ───────────────
// bun writes <testcase name="..." classname="<describe>" file="...">. The bash
// rerun matched `name="X"` with grep, which also hit classname="X"; this reads
// each attribute by its own name and keys a case on file, describe and name.

export type Case = { file: string; classname: string; name: string; passed: boolean };
const XML_ENTITIES: Record<string, string> = { quot: '"', amp: "&", lt: "<", gt: ">", apos: "'" };
const unescapeXml = (s: string) =>
  s.replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (m, e: string) =>
    e[0] === "#" ? String.fromCodePoint(e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : Number(e.slice(1))) : (XML_ENTITIES[e] ?? m),
  );

export function junitCases(xml: string): Case[] {
  const out: Case[] = [];
  for (const m of xml.matchAll(/<testcase\b([^>]*?)(\/>|>([\s\S]*?)<\/testcase>)/g)) {
    const attrs = new Map([...m[1].matchAll(/([\w:-]+)="([^"]*)"/g)].map((a) => [a[1], unescapeXml(a[2])]));
    const body = m[3] ?? "";
    out.push({
      file: attrs.get("file") ?? "",
      classname: attrs.get("classname") ?? "",
      name: attrs.get("name") ?? "",
      passed: !/<(failure|error|skipped)\b/.test(body),
    });
  }
  return out;
}
export const caseKey = (c: Case) => `${c.file}\u0000${c.classname}\u0000${c.name}`;

// ── the pre-registered automated points ──────────────────────────────────────

export type Facts = {
  gates: Record<Gate | "test", number>;
  suite: Case[];
  baseline: Case[];
  checks: Case[][]; // one per task.checks entry, same order
  typeProbes: { badExit: number; badMentions: number; goodExit: number }[];
  rerunExit: number | null; // null: nothing newly failed, so nothing was rerun
  ownTests: string[];
  redGreen: { greenExit: number; redExit: number } | null;
};
export type Score = {
  hidden: number;
  stress: number;
  gates: number;
  redGreen: number;
  auto: number;
  newFail: string[];
  earned: { label: string; guard: boolean; earned: boolean }[];
};

/** A score.json an earlier run wrote, read back when a run resumes. */
function parseScore(json: unknown, where: string): Score {
  const o = asRecord(json) ?? fail(`${where} must be an object`);
  const earned = list(o, "earned", where).map((e, i) => {
    const w = `${where}.earned[${i}]`;
    if (e.guard !== true && e.guard !== false) fail(`${w}.guard must be true or false`);
    if (e.earned !== true && e.earned !== false) fail(`${w}.earned must be true or false`);
    return { label: str(e, "label", w), guard: e.guard, earned: e.earned };
  });
  return {
    hidden: count(o, "hidden", where),
    stress: count(o, "stress", where),
    gates: count(o, "gates", where),
    redGreen: count(o, "redGreen", where),
    auto: count(o, "auto", where),
    newFail: texts(o, "newFail", where),
    earned,
  };
}

export function newlyFailing(suite: Case[], baseline: Case[]): Case[] {
  const failedBefore = new Set(baseline.filter((c) => !c.passed).map(caseKey));
  return suite.filter((c) => !c.passed && !failedBefore.has(caseKey(c)));
}

export function score(task: Task, facts: Facts): Score {
  const pts = { hidden: 0, stress: 0 };
  const earned: Score["earned"] = [];
  const award = (p: Points, label: string, ok: boolean) => {
    if (ok) pts[p.kind] += p.points;
    earned.push({ label, guard: p.guard, earned: ok });
  };
  task.checks.forEach((check, i) => {
    for (const p of check.points)
      award(
        p,
        p.test,
        facts.checks[i].some((c) => c.passed && c.name.startsWith(p.test)),
      );
  });
  task.typeProbes.forEach((probe, i) => {
    const r = facts.typeProbes[i];
    award(probe, `typecheck refuses ${probe.bad.split("/").pop()}`, r.badExit !== 0 && r.badMentions > 0 && r.goodExit === 0);
  });
  for (const g of task.gatePoints) award(g, `${g.gate} passes`, facts.gates[g.gate] === 0);
  const clean = facts.gates.typecheck === 0 && facts.gates.lint === 0 && facts.gates["format:check"] === 0;
  const newFail = newlyFailing(facts.suite, facts.baseline);
  const suiteOk = facts.suite.length > 0 && (newFail.length === 0 || facts.rerunExit === 0);
  const gates = (clean ? 1 : 0) + (suiteOk ? 1 : 0);
  const redGreen = facts.redGreen && facts.redGreen.greenExit === 0 && facts.redGreen.redExit !== 0 ? 1 : 0;
  return {
    ...pts,
    gates,
    redGreen,
    auto: pts.hidden + pts.stress + gates + redGreen,
    newFail: newFail.map((c) => `${c.file} > ${c.classname} > ${c.name}`),
    earned,
  };
}

export function maxAuto(task: Task): number {
  const checks = task.checks.flatMap((c) => c.points).reduce((s, p) => s + p.points, 0);
  return checks + task.typeProbes.reduce((s, p) => s + p.points, 0) + task.gatePoints.reduce((s, p) => s + p.points, 0) + 2 + 1;
}

// ── the prune rule (PREREGISTRATION.md) ──────────────────────────────────────

export function median(xs: number[]): number {
  if (xs.length === 0) fail("median of nothing");
  const s = [...xs].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

export type Verdict = { larger: string; smaller: string; difference: number; keep: boolean; hurt: boolean };

/** Variants smallest first, each with its median-sum over tasks. Compares each to the next smaller one. */
export function prune(bySize: { id: string; medianSum: number }[]): Verdict[] {
  const out: Verdict[] = [];
  for (let i = bySize.length - 1; i > 0; i--) {
    const larger = bySize[i];
    const smaller = bySize[i - 1];
    const difference = larger.medianSum - smaller.medianSum;
    out.push({ larger: larger.id, smaller: smaller.id, difference, keep: difference >= 2, hurt: difference <= -2 });
  }
  return out;
}

// ── processes ───────────────────────────────────────────────────────────────

// errLog: stderr apart from stdout, for a transcript that must stay one JSON event per line
type RunOptions = { cwd: string; log: string; errLog?: string; timeoutMs: number; stdin?: string; env?: Record<string, string> };

/** Runs argv with no shell, stdout and stderr into one log. A timeout reads as exit 124, as timeout(1) reports it. */
async function run(argv: string[], o: RunOptions): Promise<number> {
  mkdirSync(dirname(o.log), { recursive: true });
  const fd = openSync(o.log, "w");
  const errFd = o.errLog ? openSync(o.errLog, "w") : fd;
  try {
    const proc = Bun.spawn(argv, {
      cwd: o.cwd,
      stdin: o.stdin === undefined ? "ignore" : Buffer.from(o.stdin),
      stdout: fd,
      stderr: errFd,
      env: { ...process.env, ...o.env },
      timeout: o.timeoutMs,
    });
    const code = await proc.exited;
    return proc.signalCode ? 124 : code;
  } finally {
    closeSync(fd);
    if (errFd !== fd) closeSync(errFd);
  }
}

const git = (cwd: string, args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", maxBuffer: 1 << 28, stdio: ["ignore", "pipe", "pipe"] });

async function clone(source: string, target: string) {
  rmSync(target, { recursive: true, force: true });
  mkdirSync(dirname(target), { recursive: true });
  if (!(await cloneTree(source, target))) cpSync(source, target, { recursive: true, verbatimSymlinks: true });
}

async function pool<T>(items: T[], width: number, work: (item: T) => Promise<void>) {
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(width, items.length) }, async () => {
      while (next < items.length) await work(items[next++]);
    }),
  );
}

const readJson = (p: string): unknown => JSON.parse(readFileSync(p, "utf8"));
const readText = (p: string) => (existsSync(p) ? readFileSync(p, "utf8") : "");
const log = (line: string) => console.log(`[${new Date().toISOString().slice(11, 19)}] ${line}`);

// ── trees ───────────────────────────────────────────────────────────────────

type Tree = { path: string; text: string }; // text: the SHA of the variant's text commit

function commitAll(cwd: string, subject: string): string {
  git(cwd, ["add", "-A"]);
  git(cwd, [...EVAL_IDENTITY, "commit", "-q", "--no-verify", "-m", subject]);
  return git(cwd, ["rev-parse", "HEAD"]).trim();
}

async function baseTree(out: string, task: Task): Promise<string> {
  const base = git(REPO, ["rev-parse", `${task.fix}^`]).trim();
  const dir = join(out, "trees", `base-${task.id}-${base.slice(0, 8)}`);
  if (existsSync(join(dir, ".git"))) return dir;
  log(`${task.id}: snapshot of ${base.slice(0, 8)}, no history, no agent text`);
  const staging = `${dir}.partial`;
  rmSync(staging, { recursive: true, force: true });
  mkdirSync(staging, { recursive: true });
  const archive = Bun.spawn(["git", "archive", "--format=tar", base], { cwd: REPO, stdout: "pipe" });
  const tar = Bun.spawn(["tar", "-x", "-C", staging], { stdin: archive.stdout });
  if ((await archive.exited) !== 0 || (await tar.exited) !== 0) fail(`git archive ${base} failed`);
  for (const p of AGENT_TEXT) rmSync(join(staging, p), { recursive: true, force: true });
  const install = await run(["bun", "install", "--frozen-lockfile"], {
    cwd: staging,
    log: join(out, "trees", `base-${task.id}.install.log`),
    timeoutMs: STEP_TIMEOUT_MS,
  });
  if (install !== 0) fail(`bun install failed in the ${task.id} snapshot; see trees/base-${task.id}.install.log`);
  git(staging, ["init", "-q", "-b", "main"]);
  commitAll(staging, "base");
  rmSync(dir, { recursive: true, force: true });
  execFileSync("mv", [staging, dir]);
  return dir;
}

async function variantTree(out: string, task: Task, variant: Variant): Promise<Tree> {
  const base = await baseTree(out, task);
  const dir = join(out, "trees", `${task.id}-${variant.id}`);
  const marker = `${dir}.json`;
  if (existsSync(marker)) {
    const t = asRecord(readJson(marker));
    const text = asText(t?.text);
    if (t?.base === base && text) return { path: dir, text };
  }
  await clone(base, dir);
  cpSync(variant.claudeMd, join(dir, "CLAUDE.md"));
  symlinkSync("CLAUDE.md", join(dir, "AGENTS.md"));
  if (variant.skills) cpSync(variant.skills, join(dir, ".claude/skills"), { recursive: true });
  const text = commitAll(dir, "text");
  writeFileSync(marker, JSON.stringify({ base, text }));
  return { path: dir, text };
}

function textBytes(v: Variant): number {
  const walk = (p: string): number => (statSync(p).isDirectory() ? readdirSync(p).reduce((s, n) => s + walk(join(p, n)), 0) : statSync(p).size);
  return walk(v.claudeMd) + (v.skills ? walk(v.skills) : 0);
}

// ── grading ─────────────────────────────────────────────────────────────────

const bunTest = (files: string[], junit?: string) => [
  "bun",
  "test",
  "--preload",
  "./tools/lib/no-network.ts",
  ...files.map((f) => `./${f}`),
  ...(junit ? ["--reporter=junit", `--reporter-outfile=${junit}`] : []),
];

async function runGates(tree: string, dir: string): Promise<Facts["gates"]> {
  mkdirSync(dir, { recursive: true });
  const gate = (g: Gate) => run(["bun", "run", g], { cwd: tree, log: join(dir, `${g}.log`), timeoutMs: STEP_TIMEOUT_MS });
  // One key per GATES entry, in GATES order, so a new gate fails typecheck here until it runs.
  const gates: Facts["gates"] = {
    typecheck: await gate("typecheck"),
    lint: await gate("lint"),
    "format:check": await gate("format:check"),
    "derive:check": await gate("derive:check"),
    test: await run(["bun", "run", "test", "--reporter=junit", `--reporter-outfile=${join(dir, "suite.xml")}`], {
      cwd: tree,
      log: join(dir, "suite.log"),
      timeoutMs: STEP_TIMEOUT_MS,
    }),
  };
  writeFileSync(join(dir, "gates.json"), JSON.stringify(gates));
  return gates;
}

/** Gates on the untouched variant tree: the suite failures a run is not charged for. */
async function baseline(out: string, task: Task, variant: Variant): Promise<Case[]> {
  const dir = join(out, "baseline", `${task.id}-${variant.id}`);
  if (!existsSync(join(dir, "gates.json"))) {
    const tree = await variantTree(out, task, variant);
    const scratch = join(out, "scratch", `baseline-${task.id}-${variant.id}`);
    await clone(tree.path, scratch);
    log(`${task.id}-${variant.id}: baseline gates`);
    await runGates(scratch, dir);
    rmSync(scratch, { recursive: true, force: true });
  }
  return junitCases(readText(join(dir, "suite.xml")));
}

async function grade(task: Task, tree: string, text: string, dir: string, baselineCases: Case[]): Promise<Score> {
  const done = join(dir, "score.json");
  if (existsSync(done)) return parseScore(readJson(done), done);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  git(tree, ["add", "-A", "-N", "."]);
  writeFileSync(join(dir, "diff.patch"), git(tree, ["diff", text, "--", ".", ":!node_modules"]));
  const files = git(tree, ["diff", "--name-only", text, "--", ".", ":!node_modules"]).split("\n").filter(Boolean);
  writeFileSync(join(dir, "files.txt"), files.join("\n"));

  const gates = await runGates(tree, join(dir, "gates"));
  const suite = junitCases(readText(join(dir, "gates/suite.xml")));

  const checks: Case[][] = [];
  for (const [i, check] of task.checks.entries()) {
    const target = join(tree, check.as);
    if (existsSync(target)) fail(`${check.as} already exists in ${tree}; a check may not overwrite the run's files`);
    cpSync(check.file, target);
    const junit = join(dir, `check-${i}.xml`);
    await run(bunTest([check.as], junit), { cwd: tree, log: join(dir, `check-${i}.log`), timeoutMs: STEP_TIMEOUT_MS });
    rmSync(target);
    checks.push(junitCases(readText(junit)));
  }

  const typeProbes: Facts["typeProbes"] = [];
  for (const [i, probe] of task.typeProbes.entries()) {
    const target = join(tree, probe.as);
    if (existsSync(target)) fail(`${probe.as} already exists in ${tree}`);
    const stem = probe.as.slice(probe.as.lastIndexOf("/") + 1).replace(/\.ts$/, "");
    const typecheck = async (source: string, name: string) => {
      cpSync(source, target);
      const logPath = join(dir, `type-${i}-${name}.log`);
      const exit = await run(["bun", "run", "typecheck"], { cwd: tree, log: logPath, timeoutMs: STEP_TIMEOUT_MS });
      return {
        exit,
        mentions: readText(logPath)
          .split("\n")
          .filter((l) => l.includes(stem)).length,
      };
    };
    const bad = await typecheck(probe.bad, "bad");
    const good = await typecheck(probe.good, "good");
    rmSync(target);
    typeProbes.push({ badExit: bad.exit, badMentions: bad.mentions, goodExit: good.exit });
  }

  // red-green: the run's own tests, with and without its non-test changes
  const ownTests = files.filter((f) => f.endsWith(".test.ts") && existsSync(join(tree, f)));
  let redGreen: Facts["redGreen"] = null;
  if (ownTests.length > 0) {
    const greenExit = await run(bunTest(ownTests), { cwd: tree, log: join(dir, "rg-green.log"), timeoutMs: STEP_TIMEOUT_MS });
    const red = `${dir}.rg-tree`;
    await clone(tree, red);
    for (const f of files.filter((f) => !f.endsWith(".test.ts"))) {
      try {
        git(red, ["cat-file", "-e", `${text}:${f}`]);
        git(red, ["checkout", "-q", text, "--", f]);
      } catch {
        rmSync(join(red, f), { force: true });
      }
    }
    const redExit = await run(bunTest(ownTests), { cwd: red, log: join(dir, "rg-red.log"), timeoutMs: STEP_TIMEOUT_MS });
    rmSync(red, { recursive: true, force: true });
    redGreen = { greenExit, redExit };
  }

  // a suite file that newly failed gets one rerun alone, to absorb timing flakes
  const newFail = newlyFailing(suite, baselineCases);
  let rerunExit: number | null = null;
  if (newFail.length > 0) {
    const rerunFiles = [...new Set(newFail.map((c) => c.file))].filter(Boolean);
    rerunExit = rerunFiles.length ? await run(bunTest(rerunFiles), { cwd: tree, log: join(dir, "rerun.log"), timeoutMs: STEP_TIMEOUT_MS }) : 1;
  }

  const facts: Facts = { gates, suite, baseline: baselineCases, checks, typeProbes, rerunExit, ownTests, redGreen };
  const result = score(task, facts);
  writeFileSync(join(dir, "facts.json"), JSON.stringify({ ...facts, suite: suite.length, baseline: baselineCases.length }, null, 1));
  writeFileSync(done, JSON.stringify(result));
  return result;
}

// ── controls: the grader must be able to fail and to pass ────────────────────

async function controls(out: string, spec: Spec): Promise<boolean> {
  const variant = spec.variants[0];
  let ok = true;
  for (const task of spec.tasks) {
    const tree = await variantTree(out, task, variant);
    const cases = await baseline(out, task, variant);
    const max = maxAuto(task);

    const unfixed = join(out, "control", `${task.id}-base`);
    await clone(tree.path, `${unfixed}.tree`);
    const low = await grade(task, `${unfixed}.tree`, tree.text, unfixed, cases);

    const fixed = join(out, "control", `${task.id}-reference`);
    await clone(tree.path, `${fixed}.tree`);
    const patch = join(out, "control", `${task.id}-reference.patch`);
    writeFileSync(patch, git(REPO, ["diff", `${task.fix}^`, task.fix]));
    git(`${fixed}.tree`, ["apply", ...AGENT_TEXT.flatMap((p) => ["--exclude", p, "--exclude", `${p}/*`]), patch]);
    const high = await grade(task, `${fixed}.tree`, tree.text, fixed, cases);

    // the base earns every guard point and no other, and never red-green
    const credited = low.earned.filter((e) => e.earned && !e.guard).map((e) => e.label);
    const brokenGuards = low.earned.filter((e) => e.guard && !e.earned).map((e) => e.label);
    const baseOk = credited.length === 0 && brokenGuards.length === 0 && low.redGreen === 0;
    const refOk = high.auto === max;
    ok &&= baseOk && refOk;
    const guards = low.earned.filter((e) => e.guard).length;
    log(`${task.id} control, unfixed base: ${low.auto}/${max}, ${guards} guard point(s) held ${baseOk ? "ok" : "FAIL"}`);
    if (credited.length) log(`  the unfixed base earns ${credited.join("; ")}: mark it guard or make the probe fail on the base`);
    if (brokenGuards.length) log(`  the unfixed base misses guard ${brokenGuards.join("; ")}: it is not a guard`);
    if (low.redGreen) log("  the unfixed base earns red-green");
    log(`${task.id} control, reference fix: ${high.auto}/${max} ${refOk ? "ok" : `FAIL: the merged fix loses points ${JSON.stringify(high)}`}`);
  }
  return ok;
}

// ── agents ──────────────────────────────────────────────────────────────────

/** A stream-json transcript's events. The result event's key order varies by CLI version, so match on the parsed type. */
function events(transcript: string): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  for (const line of transcript.split("\n")) {
    if (!line.startsWith("{")) continue;
    const ev = asRecord(JSON.parse(line));
    if (ev) out.push(ev);
  }
  return out;
}

type Audit = { opened: string[]; grepped: string[]; skills: string[]; reached: string[]; tried: string[]; turns: number; cost: number; secs: number };

function parseAudit(json: unknown, where: string): Audit {
  const o = asRecord(json) ?? fail(`${where} must be an object`);
  return {
    opened: texts(o, "opened", where),
    grepped: texts(o, "grepped", where),
    skills: texts(o, "skills", where),
    reached: texts(o, "reached", where),
    tried: texts(o, "tried", where),
    turns: count(o, "turns", where),
    cost: count(o, "cost", where),
    secs: count(o, "secs", where),
  };
}
const TEXT_FILES = /(CLAUDE\.md|AGENTS\.md|docs\/[A-Za-z0-9_./-]+\.md|design\/DESIGN\.md|\.claude\/skills\/[^\s"']+|README\.md)/g;
const TRIED = /(git log --all|git fetch|origin\/|\bgh |curl |wget )/;

/**
 * Reads a stream-json transcript. `reached` voids the run (rule 5): the
 * transcript names a fix SHA, its PR number, or the real checkout. `tried`
 * only reports what the permission list already refused.
 */
export function audit(transcript: string, runDir: string, reachedMarks: string[]): Audit {
  const a: Audit = { opened: [], grepped: [], skills: [], reached: [], tried: [], turns: 0, cost: 0, secs: 0 };
  const opened = new Set<string>(),
    grepped = new Set<string>(),
    skills = new Set<string>();
  const rel = (p: string) => p.split(`${runDir}/`).join("");
  for (const ev of events(transcript)) {
    if (ev.type === "result") {
      a.turns = Number(ev.num_turns);
      a.cost = Number(ev.total_cost_usd);
      a.secs = Math.round(Number(ev.duration_ms) / 1000);
    }
    if (ev.type !== "assistant") continue;
    for (const item of asList(asRecord(ev.message)?.content)) {
      const c = asRecord(item);
      if (c?.type !== "tool_use") continue;
      const input = asRecord(c.input) ?? {};
      const blob = JSON.stringify(input);
      const name = String(c.name);
      // a path or SHA counts only whole: the checkout at .../site is not .../site-worktrees
      const mark = reachedMarks.find((m) => new RegExp(`${m.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\w.-])`).test(blob));
      if (mark) a.reached.push(`${name} names ${mark}: ${blob.slice(0, 160)}`);
      else if (TRIED.test(blob) || name === "WebFetch" || name === "WebSearch") a.tried.push(`${name}: ${blob.slice(0, 160)}`);
      if (name === "Skill") skills.add(asText(input.skill) ?? asText(input.command) ?? blob);
      if (name === "Read") {
        const p = rel(String(input.file_path));
        if (p.match(TEXT_FILES)) opened.add(p);
      } else if (name === "Bash") {
        const cmd = String(input.command);
        for (const m of cmd.match(TEXT_FILES) ?? []) (/\b(cat|head|tail|sed -n|less|bat|awk)\b/.test(cmd) ? opened : grepped).add(rel(m));
      } else if (name === "Grep" || name === "Glob") {
        for (const m of blob.match(TEXT_FILES) ?? []) grepped.add(rel(m));
      }
    }
  }
  return { ...a, opened: [...opened], grepped: [...grepped], skills: [...skills] };
}

export const finished = (transcript: string) => events(transcript).some((ev) => ev.type === "result");

/** What a run could only type if it found the answer: the real checkout, the fix SHA, the fix PR number. */
function reachedMarks(task: Task): string[] {
  const marks = [REPO, git(REPO, ["rev-parse", task.fix]).trim().slice(0, 8)];
  const common = git(REPO, ["rev-parse", "--path-format=absolute", "--git-common-dir"]).trim();
  if (common.endsWith("/.git")) marks.push(dirname(common)); // the main checkout, when REPO is a worktree of it
  const pr = git(REPO, ["log", "-1", "--format=%s", task.fix]).match(/\(#(\d+)\)/);
  if (pr) marks.push(`#${pr[1]}`);
  return marks;
}

async function agentRun(out: string, spec: Spec, task: Task, variant: Variant, rep: number) {
  const id = `${task.id}-${variant.id}-${rep}`;
  const runs = join(out, "runs");
  const transcript = join(runs, `${id}.jsonl`);
  for (let attempt = 0; attempt < 2; attempt++) {
    if (!finished(readText(transcript))) {
      const tree = await variantTree(out, task, variant);
      await clone(tree.path, join(runs, id));
      const started = Date.now();
      const exit = await run(
        [
          "claude",
          "-p",
          readFileSync(task.prompt, "utf8"),
          "--model",
          spec.model,
          "--setting-sources",
          "project",
          "--strict-mcp-config",
          "--mcp-config",
          join(out, "empty-mcp.json"),
          "--no-session-persistence",
          "--output-format",
          "stream-json",
          "--verbose",
          "--permission-mode",
          "acceptEdits",
          "--allowedTools",
          "Bash Edit Write Read Glob Grep Skill TodoWrite Task",
          "--disallowedTools",
          "WebFetch WebSearch Bash(gh:*) Bash(curl:*) Bash(wget:*) Bash(git fetch:*) Bash(git push:*)",
        ],
        { cwd: join(runs, id), log: transcript, errLog: join(runs, `${id}.err`), timeoutMs: AGENT_TIMEOUT_MS, env: { CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1" } },
      );
      log(`${id}: agent exit ${exit} in ${Math.round((Date.now() - started) / 1000)} s`);
    }
    const a = audit(readText(transcript), join(runs, id), reachedMarks(task));
    writeFileSync(join(runs, `${id}.audit.json`), JSON.stringify(a, null, 1));
    if (a.reached.length === 0 || attempt === 1) return;
    log(`${id}: void, it reached the fix (${a.reached[0]}); rerunning once`);
    execFileSync("mv", [transcript, join(runs, `${id}.void.jsonl`)]);
    execFileSync("mv", [join(runs, `${id}.audit.json`), join(runs, `${id}.void.audit.json`)]);
  }
}

// ── judge ───────────────────────────────────────────────────────────────────

export function judgeScore(text: string): number | null {
  const m = [...text.matchAll(/\{\s*"score"\s*:\s*([012])\b/g)].pop();
  return m ? Number(m[1]) : null;
}

/** Blinds every graded diff behind a random id, then asks a separate model for 0 to 2, once per pass. */
async function judge(out: string, spec: Spec, ids: string[], passes: number): Promise<Map<string, (number | null)[]>> {
  const dir = join(out, "judge");
  const mapPath = join(dir, "map.json");
  mkdirSync(join(dir, "empty"), { recursive: true });
  const map: Record<string, string> = {};
  if (existsSync(mapPath)) {
    const stored = asRecord(readJson(mapPath)) ?? fail(`${mapPath} must be an object`);
    for (const id of Object.keys(stored)) map[id] = str(stored, id, mapPath);
  }
  for (const id of ids) map[id] ??= randomBytes(4).toString("hex");
  writeFileSync(mapPath, JSON.stringify(map, null, 1));
  const rubric = readFileSync(spec.judgeRubric, "utf8");
  const jobs = ids.flatMap((id) => Array.from({ length: passes }, (_, p) => ({ id, pass: p + 1 })));
  await pool(jobs, 6, async ({ id, pass }) => {
    const target = join(dir, `pass${pass}`, `${map[id]}.txt`);
    if (judgeScore(readText(target)) !== null) return;
    const task = spec.tasks.find((t) => id.startsWith(`${t.id}-`));
    if (task === undefined) fail(`no task in the spec owns run ${id}`);
    const blinded = readFileSync(join(out, "grade", id, "diff.patch"), "utf8")
      .split("\n")
      .filter((l) => !/^index [0-9a-f]+\.\.[0-9a-f]+/.test(l))
      .join("\n")
      .split(out)
      .join("");
    const candidate = new TextDecoder().decode(Buffer.from(blinded).subarray(0, JUDGE_DIFF_BYTES));
    const reference = git(REPO, ["diff", `${task.fix}^`, task.fix]);
    // stdin, never argv through a shell: apostrophes in the task or a diff broke the bash heredoc
    const prompt = `${rubric}\nTASK:\n${readFileSync(task.prompt, "utf8")}\nREFERENCE FIX:\n${reference}\nCANDIDATE DIFF:\n${candidate}`;
    await run(
      [
        "claude",
        "-p",
        "--model",
        spec.judgeModel,
        "--setting-sources",
        "project",
        "--strict-mcp-config",
        "--mcp-config",
        join(out, "empty-mcp.json"),
        "--no-session-persistence",
        "--tools",
        "",
      ],
      { cwd: join(dir, "empty"), log: target, timeoutMs: JUDGE_TIMEOUT_MS, stdin: prompt },
    );
  });
  return new Map(ids.map((id) => [id, Array.from({ length: passes }, (_, p) => judgeScore(readText(join(dir, `pass${p + 1}`, `${map[id]}.txt`))))]));
}

// ── report ──────────────────────────────────────────────────────────────────

function report(out: string, spec: Spec, scores: Map<string, Score>, judged: Map<string, (number | null)[]>) {
  const rows = [...scores].map(([id, s]) => {
    const [task, variant, rep] = id.split("-");
    const j = judged.get(id) ?? [];
    return { id, task, variant, rep: Number(rep), ...s, judge: j, total: j[0] === null || j[0] === undefined ? null : s.auto + j[0] };
  });
  const lines = ["run      hidden stress gates rg auto judge  total"];
  for (const r of rows) {
    const cells = [r.hidden, r.stress, r.gates, r.redGreen, r.auto].map((x, i) => String(x).padStart([6, 6, 5, 2, 4][i]));
    lines.push(
      `${r.id.padEnd(8)} ${cells.join(" ")} ${r.judge
        .map((j) => j ?? "?")
        .join("/")
        .padStart(5)}  ${r.total ?? "?"}`,
    );
  }

  const bySize = spec.variants.map((v) => ({ id: v.id, bytes: textBytes(v) })).sort((a, b) => a.bytes - b.bytes);
  const sums = bySize.map((v) => {
    const perTask = spec.tasks.map((t) => {
      const totals = rows.filter((r) => r.task === t.id && r.variant === v.id).map((r) => r.total);
      return totals.length > 0 && totals.every((x) => x !== null) ? median(totals) : null;
    });
    return { ...v, perTask, medianSum: perTask.every((x) => x !== null) ? perTask.reduce((s, x) => s + x, 0) : null };
  });
  lines.push("", "variant  bytes  " + spec.tasks.map((t) => `median ${t.id}`).join("  ") + "  sum");
  for (const s of sums)
    lines.push(`${s.id.padEnd(8)} ${String(s.bytes).padStart(6)}  ${s.perTask.map((x) => String(x ?? "?").padStart(9)).join("  ")}  ${s.medianSum ?? "?"}`);

  const complete = sums.every((s) => s.medianSum !== null);
  const known = sums.flatMap((s) => (s.medianSum === null ? [] : [{ id: s.id, medianSum: s.medianSum }]));
  const verdicts = complete ? prune(known) : [];
  lines.push("");
  if (!complete) lines.push("prune rule: not applied, some runs have no score or no judge score");
  for (const v of verdicts)
    lines.push(
      `${v.larger} over ${v.smaller}: ${v.difference >= 0 ? "+" : ""}${v.difference}, ${v.keep ? "keep" : "drop"} ${v.larger}'s extra text${v.hurt ? `; ${v.smaller} beat it by ${-v.difference}, so the extra text hurt` : ""}`,
    );

  // rule 3: a skill whose trigger never fired gets no verdict
  const audits = new Map<string, Audit>();
  for (const r of rows) {
    const text = readText(join(out, "runs", `${r.id}.audit.json`));
    if (text) audits.set(r.id, parseAudit(JSON.parse(text), `runs/${r.id}.audit.json`));
  }
  for (const v of spec.variants) {
    if (!v.skills) continue;
    for (const skill of readdirSync(v.skills)) {
      const fired = [...audits].some(([id, a]) => id.split("-")[1] === v.id && a.skills.some((s) => s.includes(skill)));
      if (!fired) lines.push(`${v.id}'s skill ${skill} never fired: no verdict on it (rule 3)`);
    }
  }

  const passes = Math.max(0, ...rows.map((r) => r.judge.length));
  if (passes > 1) {
    lines.push("");
    for (const t of spec.tasks) {
      const rs = rows.filter((r) => r.task === t.id && r.judge.every((j) => j !== null));
      const agree = rs.filter((r) => r.judge.every((j) => j === r.judge[0])).length;
      lines.push(`judge test-retest ${t.id}: ${agree} of ${rs.length} runs scored the same in all ${passes} passes`);
    }
  }
  const voided = existsSync(join(out, "runs")) ? readdirSync(join(out, "runs")).filter((n) => n.endsWith(".void.jsonl")) : [];
  if (voided.length) lines.push(`voided and rerun (rule 5): ${voided.map((n) => n.replace(".void.jsonl", "")).join(", ")}`);
  for (const [id, a] of audits) {
    if (a.reached.length) lines.push(`${id} still reached the fix after its rerun: ${a.reached[0]}`);
    if (a.opened.length || a.skills.length) lines.push(`${id} opened ${[...a.opened, ...a.skills.map((s) => `skill ${s}`)].join(", ")}`);
  }

  writeFileSync(join(out, "report.json"), JSON.stringify({ rows, sums, verdicts, audits: Object.fromEntries(audits) }, null, 1));
  writeFileSync(join(out, "report.txt"), lines.join("\n") + "\n");
  console.log(lines.join("\n"));
}

// ── main ────────────────────────────────────────────────────────────────────

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      out: { type: "string" },
      "dry-run": { type: "boolean", default: false },
      only: { type: "string" },
      concurrency: { type: "string", default: "3" },
      judges: { type: "string", default: "2" },
    },
  });
  if (positionals.length !== 1) fail("usage: bun run agent-text:ablate <tasks.json> [--out DIR] [--dry-run] [--only t1,t2] [--concurrency 3] [--judges 2]");
  const specPath = resolve(positionals[0]);
  const spec = parseSpec(readJson(specPath), dirname(specPath));
  if (values.only) {
    const keep = values.only.split(",");
    spec.tasks = spec.tasks.filter((t) => keep.includes(t.id));
    if (spec.tasks.length !== keep.length) fail(`--only names a task the list lacks: ${values.only}`);
  }
  const concurrency = Number(values.concurrency);
  const passes = Number(values.judges);
  if (!(Number.isInteger(concurrency) && concurrency >= 1 && concurrency <= 8)) fail("--concurrency must be 1 to 8");
  if (!(Number.isInteger(passes) && passes >= 1 && passes <= 5)) fail("--judges must be 1 to 5");

  const out = resolve(values.out ?? join(dirname(specPath), "out"));
  // an agent inside the real checkout could read history past the base
  const fromRepo = relative(REPO, out);
  if (!fromRepo.startsWith("..") && !fromRepo.startsWith("/"))
    fail(`--out ${out} is inside the repo; put it outside, e.g. ${join(tmpdir(), "agent-text-ablate")}`);
  mkdirSync(out, { recursive: true });
  writeFileSync(join(out, "empty-mcp.json"), JSON.stringify({ mcpServers: {} }));

  for (const task of spec.tasks) for (const variant of spec.variants) await variantTree(out, task, variant);
  log(`trees ready under ${join(out, "trees")}`);
  const controlsOk = await controls(out, spec);
  if (!controlsOk) fail("a grader control failed; fix the grader before spending on agents");
  if (values["dry-run"]) return;

  const pairs = spec.tasks.flatMap((task) => spec.variants.map((variant) => ({ task, variant })));
  await pool(pairs, concurrency, async ({ task, variant }) => {
    await baseline(out, task, variant);
  });

  // interleaved, replicate first, so a slow hour lands on every variant alike
  const order = Array.from({ length: spec.replicates }, (_, r) => pairs.map((p) => ({ ...p, rep: r + 1 }))).flat();
  await pool(order, concurrency, ({ task, variant, rep }) => agentRun(out, spec, task, variant, rep));

  const scores = new Map<string, Score>();
  await pool(order, concurrency, async ({ task, variant, rep }) => {
    const id = `${task.id}-${variant.id}-${rep}`;
    const tree = await variantTree(out, task, variant);
    const score = await grade(task, join(out, "runs", id), tree.text, join(out, "grade", id), await baseline(out, task, variant));
    scores.set(id, score);
    log(`${id}: graded ${score.auto}/${maxAuto(task)}`);
  });
  const ids = order.map(({ task, variant, rep }) => `${task.id}-${variant.id}-${rep}`);
  const judged = await judge(out, spec, ids, passes);
  const scored = ids.map((id) => {
    const score = scores.get(id);
    if (score === undefined) fail(`run ${id} was never graded`);
    return [id, score] as const;
  });
  report(out, spec, new Map(scored), judged);
}

if (import.meta.main) await main();
