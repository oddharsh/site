#!/usr/bin/env bun
// typecheck.ts — run bun check on each program the root tsconfig.json references and
// hold every file's error count to config/ts-baseline.json.
//
// The baseline exists because strictNullChecks went on with errors still owed,
// and noImplicitAny after it (2026-12-31, 5,000 untyped spots). Those sit in
// their own `implicitAny` section, so typing one parameter can't pay for a new
// null error in the same file. In both, a file's count may only fall: a new error fails, and so does a fix that isn't
// recorded. After fixing errors, run `bun run typecheck -- --update`.
//
// Some programs import code from another tree (tools import Worker source, for
// instance). Only errors in a program's own tree count; the owning program
// reports the rest.
//
// `--file=<path>` is format-hook.ts's mode: it runs only the programs that own
// that file, prints the file's errors when it owes more than the baseline
// allows, and exits 2 for that alone, so the hook can tell a type error from a
// checker that couldn't run.
//
// With no arguments it checks every program except lens-reader's, which has its
// own node_modules and runs from lens-reader/package.json with config paths as
// arguments. A full run also checks that every source file, untracked ones
// too (gotcha 91), belongs to some program and is named by one of its include
// globs, because the type-aware lint only finds files a tsconfig names.
import { execFile } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { asList, asNumber, asRecord, asText } from "../src/worker/lib/parse.ts";
import { parseJsonc } from "./lib/jsonc.ts";
import { repoFiles } from "./lib/repo-files.ts";

const REPO = dirname(dirname(fileURLToPath(import.meta.url)));
const BASELINE = join(REPO, "config/ts-baseline.json");

// Which tree's errors each program reports. Explicit scopes also keep a
// partial --update from erasing another program's baseline. A test in a tests/
// directory under src/ is tools code (node and bun types), so the tools program
// owns it by pattern, and the Worker and browser programs exclude it.
const OWNS: Record<string, (string | RegExp)[]> = {
  "config/tsconfig.json": ["src/worker/", "cal/", "serendipity/", "counter/"],
  "config/tsconfig.browser.json": ["src/client/", "public/", "pipelines/"],
  "config/tsconfig.tools.json": ["tools/", "pipelines/", /^src\/(?:.+\/)?tests\//],
  "config/tsconfig.sw.json": ["src/client/sw.ts"],
  "config/tsconfig.lwe-ask.json": ["lwe-ask/"],
  "config/tsconfig.cf-garage.json": ["cf-garage/"],
  "config/tsconfig.cf-garage-test.json": ["cf-garage/test/"],
  "config/tsconfig.cal-test.json": ["cal/test/"],
  "config/tsconfig.lens-reader.json": ["lens-reader/"],
  "config/tsconfig.lens-reader-test.json": ["lens-reader/test/"],
};
const SEPARATE = ["config/tsconfig.lens-reader.json", "config/tsconfig.lens-reader-test.json"];

/** Errors allowed per file: `files` is every other kind, `implicitAny` noImplicitAny's. */
type Counts = Record<string, number>;
const SECTIONS = ["files", "implicitAny"] as const;
type Section = (typeof SECTIONS)[number];
type Baseline = Record<Section, Counts>;

// By message, because the TS7xxx codes also hold noImplicitReturns (TS7030) and
// noFallthroughCasesInSwitch (TS7029), which are bugs and not missing types.
const sectionOf = (line: string): Section => (/: error TS7\d{3}: .*\bimplicitly has\b/.test(line) ? "implicitAny" : "files");

function readBaseline(): Baseline {
  const raw = asRecord(JSON.parse(readFileSync(BASELINE, "utf8")));
  const section = (name: Section): Counts =>
    Object.fromEntries(
      Object.entries(asRecord(raw?.[name]) ?? {}).map(([file, value]) => {
        const count = asNumber(value);
        if (count === null) throw new Error(`config/ts-baseline.json: ${name}["${file}"] must be a number`);
        return [file, count];
      }),
    );
  return { files: section("files"), implicitAny: section("implicitAny") };
}

type Run = { stdout: string; stderr: string; status: number | null; signal: NodeJS.Signals | null; error: Error | null };

/** spawnSync's result, without holding up the other programs' checks. */
function run(executable: string, args: string[], cwd: string): Promise<Run> {
  return new Promise((done) => {
    const child = execFile(executable, args, { encoding: "utf8", cwd, maxBuffer: 64 << 20 }, (error, stdout, stderr) => {
      // execFile reports a nonzero exit as an error too, with the exit status
      // as its code. The status carries that one; the rest are real failures.
      const exited = asNumber(error?.code) !== null;
      done({ stdout, stderr, status: child.exitCode, signal: child.signalCode, error: exited ? null : error });
    });
  });
}

/** Execute the running Bun's checker; crashes and incomplete checks fail closed. */
async function check(root: string, config: string, flags: string[], executable: string) {
  // --all because `bun check` groups identical errors above 50. Piped
  // --no-pretty output listed all 80 of 80 without it (measured 2026-10-06 on
  // bbdc5a519), but the baseline counts lines, so it must not depend on that.
  const result = await run(executable, ["check", "-p", config, "--no-pretty", "--all", ...flags], root);
  const output = `${result.stdout}\n${result.stderr}`;
  // A Bun that predates the checker reads `check` as a package.json script.
  if (/Script not found "check"/.test(result.stderr)) {
    throw new Error(`${executable} has no \`bun check\` (gotcha 52); install the pinned Bun with \`bash .github/install-bun.sh ~/.bun/bin\``);
  }
  const diagnostics = result.stdout.split("\n").filter((line) => /^.+?\(\d+,\d+\): error TS\d+:/.test(line));
  if (
    result.error ||
    result.signal ||
    result.status === null ||
    (result.status !== 0 && (result.status !== 1 || diagnostics.length === 0)) ||
    diagnostics.some((line) => /\.json\(\d+,\d+\): error TS\d+:/.test(line)) ||
    /Stopped before type checking|error TS\d+:/.test(
      result.stdout
        .split("\n")
        .filter((line) => !diagnostics.includes(line))
        .join("\n"),
    ) ||
    /Stopped before type checking/.test(result.stderr)
  ) {
    throw new Error(`bun check could not complete ${config}:\n${result.error?.message ?? output.trim().slice(-1200)}`);
  }
  const files = result.stdout
    .split("\n")
    .filter((line) => line.startsWith(`${root}/`))
    .map((line) => line.slice(root.length + 1));
  if (files.length === 0) throw new Error(`${config} holds no files; bun check did not read the program:\n${output.trim().slice(-600)}`);
  return { files, diagnostics };
}

export async function programFiles(root: string, config: string, named = false, executable = process.execPath) {
  return (await check(root, config, ["--listFilesOnly", ...(named ? ["--noResolve"] : [])], executable)).files;
}

const owned = (file: string, owns: readonly (string | RegExp)[]) => owns.some((scope) => (scope instanceof RegExp ? scope.test(file) : file.startsWith(scope)));

export async function checkProgram(root: string, config: string, owns: readonly (string | RegExp)[], executable = process.execPath) {
  // -i keeps a <config>.bun-check.tsbuildinfo beside each config, so a warm
  // local run rechecks only what changed. Measured 2026-12-19 on bun 1.5.0 over
  // all 10 programs, 5 rounds: 404-414 ms full, 130-133 ms warm. The same 352
  // diagnostics and 2,312 listed files on the tools program either way, and a
  // planted break in a shared export drew the same 6 errors. CI starts with no
  // tsbuildinfo, so validate is always a full check.
  const { files, diagnostics } = await check(root, config, ["--listFiles", "-i"], executable);
  const counts: Counts = {};
  const implicitAny: Counts = {};
  const errors: string[] = [];
  for (const line of diagnostics) {
    const at = /^(.+?)\(\d+,\d+\):/.exec(line);
    if (at === null) throw new Error(`a diagnostic line names no file(line,col): ${line}`);
    const file = at[1];
    if (!owned(file, owns)) continue;
    const into = sectionOf(line) === "implicitAny" ? implicitAny : counts;
    into[file] = (into[file] ?? 0) + 1;
    errors.push(line);
  }
  return { files, counts, implicitAny, errors };
}

export function baselineProblems(actual: Record<string, number>, declared: Record<string, number>, inScope: (file: string) => boolean) {
  const problems: string[] = [];
  for (const [file, count] of Object.entries(actual)) {
    const was = declared[file];
    if (was === undefined) problems.push(`${file}: ${count} error(s), and the baseline has none for it`);
    else if (count > was) problems.push(`${file}: ${count} error(s), up from ${was}`);
    else if (count < was) problems.push(`${file}: ${count} error(s), down from ${was}; run \`bun run typecheck -- --update\``);
  }
  for (const file of Object.keys(declared)) {
    if (inScope(file) && !(file in actual)) problems.push(`${file}: now clean; run \`bun run typecheck -- --update\``);
  }
  return problems;
}

type Checked = Awaited<ReturnType<typeof checkProgram>>;

/** Each section's per-file counts, summed over the programs that own the file. */
function tally(results: readonly Checked[]): Baseline {
  const sum = (pick: (result: Checked) => Counts): Counts => {
    const counts = new Map<string, number>();
    for (const result of results) for (const [file, n] of Object.entries(pick(result))) counts.set(file, (counts.get(file) ?? 0) + n);
    return Object.fromEntries([...counts].sort((a, b) => a[0].localeCompare(b[0])));
  };
  return { files: sum((r) => r.counts), implicitAny: sum((r) => r.implicitAny) };
}

const MAX_SHOWN = 20;

/** The errors of every file over its baseline, since a count alone can't be fixed. */
export function overBaseline(actual: Baseline, declared: Baseline, errors: readonly string[]): string[] {
  const over = SECTIONS.flatMap((section) => {
    const files = Object.keys(actual[section]).filter((file) => actual[section][file] > (declared[section][file] ?? 0));
    return [...new Set(errors)].filter((line) => sectionOf(line) === section && files.some((file) => line.startsWith(`${file}(`)));
  });
  return over.length > MAX_SHOWN ? [...over.slice(0, MAX_SHOWN), `... and ${over.length - MAX_SHOWN} more`] : over;
}

/** format-hook.ts's mode: 2 when this file owes more than the baseline allows, else 0. */
async function checkFile(file: string): Promise<number> {
  const programs = defaultPrograms().filter((config) => owned(file, OWNS[config] ?? []));
  const results = await Promise.all(programs.map((config) => checkProgram(REPO, config, OWNS[config])));
  const only = (counts: Counts): Counts => (file in counts ? { [file]: counts[file] } : {});
  const all = tally(results);
  const actual: Baseline = { files: only(all.files), implicitAny: only(all.implicitAny) };
  const declared = readBaseline();
  const lines = overBaseline(
    actual,
    declared,
    results.flatMap((r) => r.errors),
  );
  if (!lines.length) return 0;
  const allowed = SECTIONS.map((s) => `${declared[s][file] ?? 0} ${s === "files" ? "type error(s)" : "implicit any"}`).join(" and ");
  console.error(
    `typecheck: ${file} has more type errors than config/ts-baseline.json allows (${allowed}). Type what you added; don't raise the baseline.\n  ${lines.join("\n  ")}`,
  );
  return 2;
}

export function coverageProblems(owned: string[], covered: Set<string>, named: Set<string>) {
  return owned.flatMap((file) => {
    if (!covered.has(file)) return [`${file}: belongs to no bun check program; add it to the include of the program whose globals match how it runs`];
    if (!named.has(file)) return [`${file}: reached only through imports; name it in an include so the type-aware lint checks it`];
    return [];
  });
}

/** Every program the root tsconfig.json references, in its order. */
export function referencedPrograms(root = REPO) {
  return asList(asRecord(parseJsonc(readFileSync(join(root, "tsconfig.json"), "utf8")))?.references).map((reference, i) => {
    const path = asText(asRecord(reference)?.path);
    if (path === null) throw new Error(`tsconfig.json: references[${i}].path must be a non-empty string`);
    return path;
  });
}

/** What a run with no arguments checks: the references minus the ones with their own node_modules. */
export function defaultPrograms(root = REPO) {
  return referencedPrograms(root).filter((c) => !SEPARATE.includes(c));
}

const summary = (counts: Baseline) =>
  SECTIONS.map((section) => {
    const values = Object.values(counts[section]);
    return `${values.reduce((a, b) => a + b, 0)} baselined ${section === "files" ? "error(s)" : "implicit any"} across ${values.length} file(s)`;
  }).join(", ");

async function main() {
  if (!process.versions.bun) throw new Error("run this checker with bun tools/typecheck.ts");
  const referenced = referencedPrograms();
  const unknown = referenced.filter((c) => !(c in OWNS));
  if (unknown.length) {
    console.error(`typecheck: tsconfig.json references ${unknown.join(", ")}, which tools/typecheck.ts has no owner for`);
    process.exit(1);
  }

  const edited = process.argv.find((a) => a.startsWith("--file="));
  if (edited !== undefined) {
    process.exitCode = await checkFile(edited.slice("--file=".length));
    return;
  }

  const args = process.argv.slice(2).filter((a) => !a.startsWith("--"));
  const update = process.argv.includes("--update");
  const full = args.length === 0;
  const programs = full ? defaultPrograms() : args;

  const stranger = programs.find((c) => !(c in OWNS));
  if (stranger !== undefined) {
    console.error(`typecheck: ${stranger} is not a program tools/typecheck.ts knows`);
    process.exit(1);
  }

  // Every pass is its own process reading its own program, so they all run at
  // once and the wall time is the slowest one, not the sum of 20. Measured
  // 2026-12-26 on bun 1.5.0, 12 alternating warm pairs on a 14-core Mac at a
  // load average of 500: 14.9 s one at a time, 6.0 s at once, same CPU.
  const coverage = full && !update;
  const [results, separate, selected] = await Promise.all([
    Promise.all(programs.map((config) => checkProgram(REPO, config, OWNS[config]))),
    Promise.all((coverage ? SEPARATE : []).map((config) => programFiles(REPO, config))),
    // Disabling import resolution leaves the files selected directly by the
    // config. Bun owns include/exclude/extends semantics; no second glob parser
    // or TypeScript CLI is needed to distinguish named from imported source.
    Promise.all((coverage ? referenced : []).map((config) => programFiles(REPO, config, true))),
  ]);

  const covered = new Set([...separate.flat(), ...results.flatMap((r) => r.files)]);
  const actual = tally(results);
  const declared = readBaseline();
  const inScope = (f: string) => programs.some((c) => owned(f, OWNS[c]));

  if (update) {
    const merged = (section: Section): Counts => {
      const kept = Object.entries(declared[section]).filter(([f]) => !inScope(f));
      return Object.fromEntries([...kept, ...Object.entries(actual[section])].sort((a, b) => a[0].localeCompare(b[0])));
    };
    writeFileSync(BASELINE, `${JSON.stringify({ files: merged("files"), implicitAny: merged("implicitAny") }, null, 2)}\n`);
    console.log(`typecheck: baseline rewritten from ${programs.length} program(s), ${summary(actual)}`);
    process.exit(0);
  }

  const problems = [
    ...baselineProblems(actual.files, declared.files, inScope),
    ...baselineProblems(actual.implicitAny, declared.implicitAny, inScope).map((p) => `noImplicitAny, ${p}`),
  ];

  if (full) {
    const NOT_SOURCE = ["src/dict/", "tools/fixtures/"];
    // Untracked files count: a new module outside every program has to fail
    // here before `git add`, not first in CI (gotcha 91).
    const owned = repoFiles([], REPO).filter((f) => /\.(?:js|mjs|cjs|ts)$/.test(f) && !NOT_SOURCE.some((prefix) => f.startsWith(prefix)));
    problems.push(...coverageProblems(owned, covered, new Set(selected.flat())));
  }

  console.log(`typecheck: ${programs.length} program(s), ${summary(actual)}`);
  if (problems.length) {
    console.error(`\ntypecheck: FAILED against config/ts-baseline.json\n  - ${problems.join("\n  - ")}`);
    const lines = overBaseline(
      actual,
      declared,
      results.flatMap((r) => r.errors),
    );
    if (lines.length) console.error(`\nevery error in the files that went up:\n  ${lines.join("\n  ")}`);
    process.exit(1);
  }
}

if (import.meta.main) {
  try {
    await main();
  } catch (error) {
    console.error(`typecheck: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}
