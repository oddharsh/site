// bun-gates.ts — the gates a candidate bun has to clear, shared by the two
// scripts that run them.
//
// `bump-bun-pin.ts` proposes a newer STABLE bun and carried these inline until
// 2026-09-14, when `canary-bun.ts` wanted the same five against the rolling
// canary. Two copies of a byte-identical-build gate agree on the day they are
// written and rot separately after, which is the argument lib/bun-pin.ts
// already makes for the zstd probe, so the gates moved here and both scripts
// call them. The bumper decides WHETHER to run them (release age, npm
// carrying the version) and what to do after (write the pin); the canary
// script never writes anything. What they share is the middle.
//
// Each gate returns a record rather than printing, so a caller can render a
// table for a terminal or a JSON file for a workflow. `ok` is the verdict,
// `detail` is one line, `notes` are the lines worth reading under a failure.
//
// The build gate THROWS on a failed build rather than exiting, because
// `process.exit()` skips `finally` and the finally is what puts `.build/`
// back. Inherited from the retired check-bun.ts, which left the tree holding
// a half-written `.build/` beside an orphan baseline the first time a bun
// old enough to fail the build ran through it.

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";

import { ZSTD_DICTIONARY_PROBE, interpretZstdProbe } from "./bun-pin.ts";
import { parseJsonc } from "./jsonc.ts";
import { outputTail } from "./output-tail.ts";

export type Gate = { name: string; ok: boolean; detail: string; notes?: string[] };

const run = (cmd: string, args: string[], opts: Record<string, unknown> = {}) => spawnSync(cmd, args, { encoding: "utf8", ...opts });

/**
 * Fetch a bun binary into `work` and return its path. Two shapes: a GitHub
 * release ZIP (the rolling `canary` tag, and releases) and an npm `.tgz`
 * (`@oven/bun-<platform>`, which is where DATED canaries live). Pass the
 * registry's `integrity` for the tgz and the bytes are checked before they
 * are unpacked, which the zip path has never been able to offer. Throws.
 */
export async function downloadBun(url: string, work: string, integrity?: string): Promise<string> {
  rmSync(work, { recursive: true, force: true });
  mkdirSync(work, { recursive: true });
  const bytes = await fetchVerified(url, integrity);
  // Bun.Archive reads tar and tgz only ("Unrecognized archive format" on a ZIP, bun 1.4.4), so the release ZIP keeps unzip.
  if (url.endsWith(".tgz")) await new Bun.Archive(bytes).extract(work);
  else {
    const archive = join(work, "bun.zip");
    writeFileSync(archive, bytes);
    const unpack = run("unzip", ["-qo", archive, "-d", work]);
    if (unpack.status !== 0) throw new Error(`unzip failed: ${(unpack.stderr || "").trim()}`);
  }

  const findBun = (dir: string): string | null => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const next = join(dir, entry.name);
      if (entry.isDirectory()) {
        const deeper = findBun(next);
        if (deeper) return deeper;
      } else if (entry.isFile() && entry.name === "bun") return next;
    }
    return null;
  };
  const exe = findBun(work);
  if (!exe) throw new Error(`no bun binary inside ${url}`);
  chmodSync(exe, 0o755);
  return exe;
}

async function fetchVerified(url: string, integrity?: string): Promise<Buffer> {
  const res = await fetch(url, { redirect: "follow" });
  if (!res.ok) throw new Error(`could not download ${url}: HTTP ${res.status}`);
  const bytes = Buffer.from(await res.arrayBuffer());
  if (integrity) {
    const got = `sha512-${createHash("sha512").update(bytes).digest("base64")}`;
    if (got !== integrity) throw new Error(`${url} does not match the registry's integrity: got ${got}, registry says ${integrity}`);
  }
  return bytes;
}

/** `--version` is the plain triple even on a canary; `--revision` carries the suffix and commit. */
export function bunIdentity(exe: string) {
  return {
    version: run(exe, ["--version"]).stdout?.trim() || "",
    revision: run(exe, ["--revision"]).stdout?.trim() || "",
  };
}

// THE SILENT ONE. See ZSTD_DICTIONARY_PROBE for why a runtime that accepts the
// option and ignores it produces nothing an API can report.
export function zstdGate(exe: string): Gate {
  const out = run(exe, ["-e", ZSTD_DICTIONARY_PROBE]);
  const verdict = interpretZstdProbe(out.stdout);
  return {
    name: "zstd honours `dictionary`",
    ok: verdict.honoured === true,
    detail: verdict.honoured === true ? verdict.detail : `${verdict.detail}  <-- every dcz delta would be plain zstd`,
  };
}

// READ. `--dry-run` so a candidate runtime never writes into node_modules the
// pinned one is about to build with.
export function lockfileReadGate(exe: string, root: string): Gate {
  const out = run(exe, ["install", "--frozen-lockfile", "--dry-run"], { cwd: root });
  const ok = out.status === 0;
  return { name: "reads the committed bun.lock", ok, detail: ok ? "frozen install resolves" : outputTail(out, 2) };
}

// WRITE. A mirror of the manifests alone, resolved by each runtime back to
// back, which is what controls for registry drift: a caret range that floated
// upstream floats for both, seconds apart, so a difference between the two is
// attributable to the runtime rather than to the registry.
//
// Only the FORMAT fields fail. Comparing the whole file would fail on drift,
// measured 2026-08-24: the pinned bun does not reproduce the committed
// bun.lock byte-for-byte, because `vite` had moved 8.2.1 to 8.2.2 under a
// caret since the lockfile was written. That is a fact about the registry.
export function lockfileFormatGate(candidate: string, pinned: string, root: string, work: string): Gate {
  const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  const manifests = ["package.json", "bunfig.toml", ...(pkg.workspaces ?? []).map((w: string) => join(w, "package.json"))];
  const lockVersions: Record<string, string | null> = {};
  const texts: Record<string, string> = {};

  for (const [label, exe] of [
    ["pinned", pinned],
    ["candidate", candidate],
  ] as const) {
    const mirror = join(work, `lock-${label}`);
    rmSync(mirror, { recursive: true, force: true });
    for (const rel of manifests) {
      const dest = join(mirror, rel);
      mkdirSync(dirname(dest), { recursive: true });
      copyFileSync(join(root, rel), dest);
    }
    const out = run(exe, ["install", "--lockfile-only"], { cwd: mirror });
    const lock = join(mirror, "bun.lock");
    if (out.status !== 0 || !existsSync(lock)) {
      lockVersions[label] = null;
      continue;
    }
    const text = readFileSync(lock, "utf8");
    texts[label] = text;
    // bun.lock is JSONC: it carries trailing commas, so `JSON.parse` rejects it.
    const parsed = parseJsonc(text);
    lockVersions[label] = `lockfileVersion ${parsed.lockfileVersion} / configVersion ${parsed.configVersion}`;
  }

  const committed = parseJsonc(readFileSync(join(root, "bun.lock"), "utf8"));
  const committedFormat = `lockfileVersion ${committed.lockfileVersion} / configVersion ${committed.configVersion}`;
  const same = lockVersions.pinned !== null && lockVersions.pinned === lockVersions.candidate && lockVersions.candidate === committedFormat;
  const notes: string[] = [];
  if (same && texts.pinned !== texts.candidate) {
    notes.push("the two runtimes resolved the same manifests to DIFFERENT lockfile contents, which registry drift");
    notes.push("cannot explain across seconds. Read the diff before merging; the format gate above passed.");
  }
  return {
    name: "writes the committed lockfile format",
    ok: same,
    detail: same
      ? committedFormat
      : `committed ${committedFormat}, pinned ${lockVersions.pinned ?? "wrote nothing"}, candidate ${lockVersions.candidate ?? "wrote nothing"}`,
    notes,
  };
}

/** sha256 of every file under `dir`, keyed by relative path. */
export function hashTree(dir: string) {
  const files = new Map<string, string>();
  const walk = (abs: string) => {
    for (const entry of readdirSync(abs, { withFileTypes: true })) {
      const next = join(abs, entry.name);
      if (entry.isDirectory()) walk(next);
      else if (entry.isFile()) files.set(relative(dir, next), createHash("sha256").update(readFileSync(next)).digest("hex"));
    }
  };
  walk(dir);
  return files;
}

// The build's own stopwatch. tools/build.ts writes its phase table (wall and
// CPU milliseconds) to `.build/phases.json`, beside `.build/public` rather than
// in it, so no byte of it ships, and no two builds agree on it. Hashed, it
// failed this gate for every candidate from 2026-10-13, when the table
// landed: the canary tripwire's only differing file on 408c9374b was this one
// (gotcha 68).
export const BUILD_TIMINGS = ["phases.json"];

/** hashTree minus the files that record how long the build took rather than what it built. */
export function builtBytes(dir: string) {
  const files = hashTree(dir);
  for (const rel of BUILD_TIMINGS) files.delete(rel);
  return files;
}

/** The three lists that separate two hashed trees. Empty everywhere means identical. */
export function diffTrees(a: Map<string, string>, b: Map<string, string>) {
  const onlyA = [...a.keys()].filter((k) => !b.has(k));
  const onlyB = [...b.keys()].filter((k) => !a.has(k));
  const differing = [...a.keys()].filter((k) => b.has(k) && a.get(k) !== b.get(k));
  return { onlyA, onlyB, differing, identical: onlyA.length === 0 && onlyB.length === 0 && differing.length === 0 };
}

// THE REAL BAR, and higher than "the build succeeds": one differing byte
// mints a different URL, orphans every a-dict snapshot naming the old hash,
// and moves the CSP hashes documents are served under.
//
// Leaves `.build/` holding the PINNED output. A tree staged by a runtime this
// repo has not adopted is not something a later `wrangler deploy` should find.
export function byteIdenticalBuildGate(candidate: string, pinned: string, root: string): Gate {
  const BUILD = join(root, ".build");
  const SHADOW = join(root, ".build.pinned-baseline");

  const build = (label: string, exe: string) => {
    const started = process.hrtime.bigint();
    const out = run(exe, ["tools/build.ts"], { cwd: root, stdio: ["ignore", "pipe", "pipe"] });
    const ms = Number(process.hrtime.bigint() - started) / 1e6;
    if (out.status !== 0) {
      throw new Error(`${label} build failed (exit ${out.status}):\n${outputTail(out, 6)}`);
    }
    return ms;
  };

  if (existsSync(SHADOW)) rmSync(SHADOW, { recursive: true, force: true });
  let restored = false;
  try {
    rmSync(BUILD, { recursive: true, force: true });
    const pinnedMs = build("pinned", pinned);
    renameSync(BUILD, SHADOW);
    const candidateMs = build("candidate", candidate);

    const a = builtBytes(SHADOW);
    const b = builtBytes(BUILD);
    const d = diffTrees(a, b);

    rmSync(BUILD, { recursive: true, force: true });
    renameSync(SHADOW, BUILD);
    restored = true;

    return {
      name: "build output is byte-identical",
      ok: d.identical,
      detail: d.identical
        ? `${a.size} files, pinned ${(pinnedMs / 1000).toFixed(1)}s vs candidate ${(candidateMs / 1000).toFixed(1)}s`
        : `${d.differing.length} differing, ${d.onlyA.length} pinned-only, ${d.onlyB.length} candidate-only`,
      notes: [...d.differing, ...d.onlyA, ...d.onlyB].slice(0, 20),
    };
  } finally {
    if (!restored && existsSync(SHADOW)) {
      rmSync(BUILD, { recursive: true, force: true });
      renameSync(SHADOW, BUILD);
    }
  }
}

/**
 * The arguments `bun run test` hands to `bun test`, read out of package.json
 * rather than restated. A suite run with different flags is a different suite
 * from the one `validate` gates on, and a restated copy is how the two drift.
 */
export function suiteArgs(root: string): string[] {
  const script = String(JSON.parse(readFileSync(join(root, "package.json"), "utf8")).scripts?.test ?? "");
  const [cmd, sub, ...args] = script.trim().split(/\s+/);
  if (cmd !== "bun" || sub !== "test" || !args.length)
    throw new Error(`package.json's test script is ${JSON.stringify(script)}; the suite gate expects \`bun test <flags> <paths>\``);
  return args;
}

/**
 * The pass and fail counts from bun test's closing summary, read ONLY from
 * those summary rows (` 1217 pass` / ` 0 fail`, each on its own line). An
 * unanchored `/(\d+) fail/` takes the first match anywhere in the output, and
 * a passing test's own name can carry one: from #1113 on 2026-10-02, the row
 * "(pass) ... a renamed D1 fails" read as "1 fail", so every nightly from
 * 2026-10-03 reported "1 fail" under a suite that printed "0 fail" and filed
 * two RED issues against a bun that was fine. -1 means no summary was found.
 *
 * `bun run --filter <pkg> <script>` prefixes every line with "<pkg> <script>: ",
 * so the cal gates read "cal-aadhar-sh test:  88 pass". The anchor allows that
 * one prefix and nothing else. Without it, the anchored read found no summary
 * and both cal gates reported "0 pass, -1 fail" over a suite that passed
 * (#1124, #1170, from the first nightly after #1134 added the anchor).
 */
export function suiteCounts(text: string): { pass: number; fail: number } {
  return {
    pass: Number(text.match(/^(?:[^\s:]+ [^\s:]+: )?\s*(\d+) pass$/m)?.[1] ?? 0),
    fail: Number(text.match(/^(?:[^\s:]+ [^\s:]+: )?\s*(\d+) fail$/m)?.[1] ?? -1),
  };
}

/** A gate's one-line reading of those counts. A missing summary says so, rather than printing "-1 fail" as if a test had failed. */
export function suiteCountsText({ pass, fail }: { pass: number; fail: number }): string {
  return fail < 0 ? "no bun test summary in the output" : `${pass} pass, ${fail} fail`;
}

// THE GATE RUNS `bun run test`'s OWN FLAGS, and restating them is what broke
// it. It used to pass `--preload` alone, on the argument that a suite without
// the preload is a different suite from `validate`'s. True, and the same holds
// for `--timeout=30000`, which it dropped: the suite ran on bun's 5s per-test
// default, so the one test that cargo-builds timbrado's engine cold was killed
// at 5010ms every night from 2026-09-15, and the bumper proposed nothing while
// exiting green. The notes carry the `error:` lines as well as the `(fail)`
// ones, because a gate that names only the failing test leaves the reader to
// reproduce it before they learn why.
export function contractSuiteGate(exe: string, root: string, timeoutMs = 15 * 60_000): Gate {
  const out = run(exe, ["test", ...suiteArgs(root)], { cwd: root, timeout: timeoutMs });
  const text = `${out.stdout}\n${out.stderr}`;
  const counts = suiteCounts(text);
  const { pass, fail } = counts;
  const timedOut = out.signal === "SIGTERM";
  const telling = text
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.startsWith("(fail)") || l.startsWith("error:"));
  return {
    name: "contract suite passes under the candidate",
    ok: !timedOut && fail === 0 && pass > 0,
    detail: timedOut ? `hung past ${timeoutMs / 1000}s` : suiteCountsText(counts),
    notes: [...new Set(telling)].slice(0, 10),
  };
}

// Cal's suite boots wrangler's own harness under bun, which is the one
// runtime-sensitive thing in the tree the contract suite never touches:
// oven-sh/bun#39247 is a hang in exactly that harness (the undici shim ignores
// the `dispatcher` init option miniflare passes), and a fix that lands or a
// regression that returns shows up here first. The timeout is what makes a
// hang a verdict rather than a stuck job.
export function calSuiteGate(exe: string, root: string, timeoutMs = 5 * 60_000): Gate {
  const out = run(exe, ["run", "--filter", "cal-aadhar-sh", "test"], { cwd: root, timeout: timeoutMs });
  const text = `${out.stdout}\n${out.stderr}`;
  const counts = suiteCounts(text);
  const { pass, fail } = counts;
  const timedOut = out.signal === "SIGTERM";
  return {
    name: "cal suite passes under the candidate (wrangler harness)",
    ok: !timedOut && fail === 0 && pass > 0 && out.status === 0,
    detail: timedOut ? `hung past ${timeoutMs / 1000}s, which is the shape of oven-sh/bun#39247` : suiteCountsText(counts),
    notes: text
      .split("\n")
      .filter((l) => l.includes("(fail)"))
      .slice(0, 10)
      .map((l) => l.trim()),
  };
}

// THE CHECKER. Since 1.4.3 (2026-10-10) the type checker and the type-aware
// lint ship inside the bun binary, so every pin bump swaps the checker too,
// and none of the gates above runs it. `bun check` is Bun's port of
// typescript-go and says it reports what tsc 7 reports. If a candidate stops
// reporting some class of error, `bun run typecheck` stays green on every
// file that has none today, which is most of them: the baseline only notices
// counts that move in files it already lists.
//
// So the reference is Microsoft's own tsc at TSC_REFERENCE, the release the pinned
// checker matches byte for byte (measured below), fetched from the registry
// by exact version and checked against its sha512. Diagnostics compare as a multiset of blocks
// (the `file(l,c): error TSn:` line plus the chain lines under it), so output
// order can't fail the gate and a dropped duplicate still does. When Bun moves
// its port to a newer TypeScript, this gate reads the move as disagreement:
// read the candidate's release notes, then bump TSC_REFERENCE.
//
// Measured 2026-10-17 on 611e002, pinned bun 1.4.3-canary.20261013.1 against
// tsc 7.0.2, the eight programs `bun run typecheck` checks: 1629 diagnostics
// (that checkout had no wrangler, so no generated Workers types), and stdout
// byte-identical program by program.
//
// Moved to 7.1.2 on 2026-12-18 for bun 1.5.0, whose checker follows
// TypeScript 7.1: 1.5.0 and tsc 7.1.2 print the same 471 diagnostics across
// the eight programs, while against 7.0.2 it differed on 2 in tools (a new
// error code and a shorter printed type). The pinned 1.4 disagrees in 1.
export const TSC_REFERENCE = "7.1.2";

/** Fetch Microsoft's native tsc for this host into `work` and return its path. Its lib .d.ts files sit beside it. Throws. */
export async function downloadTsc(work: string, version: string = TSC_REFERENCE): Promise<string> {
  const name = `@typescript/typescript-${process.platform}-${process.arch}`;
  const res = await fetch(`https://registry.npmjs.org/${name}/${version}`, { headers: { accept: "application/json" } });
  if (!res.ok) throw new Error(`registry has no ${name}@${version} (HTTP ${res.status})`);
  const doc = await res.json();
  const tarball = String(doc?.dist?.tarball ?? "");
  const integrity = String(doc?.dist?.integrity ?? "");
  if (!tarball.endsWith(".tgz") || !integrity.startsWith("sha512-"))
    throw new Error(`registry document for ${name}@${version} carries no tarball or no sha512`);

  rmSync(work, { recursive: true, force: true });
  mkdirSync(work, { recursive: true });
  await new Bun.Archive(await fetchVerified(tarball, integrity)).extract(work);
  const exe = join(work, "package", "lib", process.platform === "win32" ? "tsc.exe" : "tsc");
  if (!existsSync(exe)) throw new Error(`no tsc binary inside ${tarball}`);
  chmodSync(exe, 0o755);
  const reported = run(exe, ["--version"]).stdout?.trim();
  if (reported !== `Version ${version}`) throw new Error(`${name}@${version} reports ${JSON.stringify(reported)}`);
  return exe;
}

/** tsc's `--pretty false` output (and `bun check --no-pretty`'s) as one string per diagnostic, chain lines included. */
export function diagnosticBlocks(stdout: string): string[] {
  const blocks: string[] = [];
  for (const line of stdout.split("\n")) {
    // On a GitHub runner `bun check` also prints each diagnostic as an
    // `::error file=...` workflow command beside the plain line. Read as
    // blocks, the first canary dispatch (2026-10-17, run 39047970908) had
    // every program "disagree" by exactly its own diagnostic count. Locally
    // only GITHUB_ACTIONS=true with RUNNER_DEBUG=1 reproduces it, so the
    // lines are skipped here rather than switched off by environment. A
    // checker that printed ONLY annotations still fails: tsc's lines go
    // unmatched.
    if (!line.trim() || line.startsWith("::")) continue;
    // Chain lines are indented under their diagnostic. Any other unindented
    // line opens a block of its own, so nothing printed falls out of the
    // comparison.
    if (!/^\s/.test(line) || !blocks.length) blocks.push(line);
    else blocks[blocks.length - 1] += `\n${line}`;
  }
  return blocks;
}

/** The blocks each side has that the other lacks, counting duplicates. */
export function diffDiagnostics(reference: string[], candidate: string[]) {
  const left = new Map<string, number>();
  for (const b of reference) left.set(b, (left.get(b) ?? 0) + 1);
  const onlyCandidate: string[] = [];
  for (const b of candidate) {
    const n = left.get(b) ?? 0;
    if (n) left.set(b, n - 1);
    else onlyCandidate.push(b);
  }
  const onlyReference = [...left].flatMap(([b, n]) => Array<string>(n).fill(b));
  return { onlyReference, onlyCandidate, agree: onlyReference.length === 0 && onlyCandidate.length === 0 };
}

/**
 * What a checker's exit says, compared instead of the raw code. tsc 7.0 exits
 * 1 when `--noEmit` finds errors, tsc 7.1 exits 2 (outputs skipped), and
 * `bun check` exits 1 on both lines (measured 2026-12-18: tsc 7.1.2 and bun
 * 1.5.0 print identical diagnostics on config/tsconfig.json, exits 2 and 1).
 * An exit of 2 with no diagnostic printed is a crash, as is anything else.
 */
const isTsError = (block: string) => /\berror TS\d+:/.test(block);

export function checkerVerdict(status: number | null, diagnostics: number): "clean" | "errors" | "crashed" {
  if (status === 0) return "clean";
  if (status === 1) return "errors";
  if (status === 2 && diagnostics > 0) return "errors";
  return "crashed";
}

/**
 * The candidate's `bun check` against tsc, program by program, with the pinned
 * bun read the same way so the notes say whether a disagreement is new. THROWS
 * when tsc itself cannot finish a program, because then there is no reference.
 */
export function checkerAgreementGate(candidate: string, pinned: string, tsc: string, root: string, programs: string[]): Gate {
  const opts = { cwd: root, maxBuffer: 64 << 20 };
  const bunCheck = (exe: string, config: string) => run(exe, ["check", "-p", config, "--no-pretty", "--all"], opts);
  const notes: string[] = [];
  let total = 0;
  let disagreeing = 0;
  let pinnedDisagreeing = 0;
  for (const config of programs) {
    const ref = run(tsc, ["-p", config, "--noEmit", "--pretty", "false"], opts);
    const reference = diagnosticBlocks(ref.stdout);
    const refVerdict = checkerVerdict(ref.status, reference.filter(isTsError).length);
    if (ref.error || refVerdict === "crashed") throw new Error(`tsc ${TSC_REFERENCE} could not check ${config} (exit ${ref.status}): ${outputTail(ref, 4)}`);
    total += reference.length;
    const cand = bunCheck(candidate, config);
    const candBlocks = diagnosticBlocks(cand.stdout ?? "");
    const d = diffDiagnostics(reference, candBlocks);
    const pin = diffDiagnostics(reference, diagnosticBlocks(bunCheck(pinned, config).stdout ?? ""));
    if (!pin.agree) pinnedDisagreeing++;
    if (d.agree && checkerVerdict(cand.status, candBlocks.filter(isTsError).length) === refVerdict) continue;
    disagreeing++;
    notes.push(
      `${config}: tsc exit ${ref.status} with ${reference.length}, candidate exit ${cand.status}, ${d.onlyReference.length} only in tsc, ${d.onlyCandidate.length} only in bun check; the pinned bun ${pin.agree ? "agrees with tsc, so this is new" : "disagrees too"}`,
    );
    for (const b of d.onlyReference.slice(0, 3)) notes.push(`  - tsc: ${b.split("\n")[0]}`);
    for (const b of d.onlyCandidate.slice(0, 3)) notes.push(`  + bun: ${b.split("\n")[0]}`);
    if (cand.status !== 0 && cand.status !== 1) notes.push(`  ${outputTail(cand, 2)}`);
  }
  return {
    name: `bun check agrees with tsc ${TSC_REFERENCE}`,
    ok: disagreeing === 0,
    detail:
      disagreeing === 0
        ? `${programs.length} programs, ${total} diagnostics, every one identical${pinnedDisagreeing ? ` (the pinned bun disagrees in ${pinnedDisagreeing})` : ""}`
        : `${disagreeing} of ${programs.length} programs disagree`,
    notes,
  };
}
