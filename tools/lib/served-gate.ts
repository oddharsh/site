// served-gate.ts: which CI jobs a change can skip, and why.
//
// Two facts decide, and they answer different questions.
//
// The BYTES say whether the site moved. ci.yml's first job builds the base
// beside HEAD and compares everything workerd would read to answer a request
// (servedHash in changed-pages.ts). The same inputs give the same answers, so
// this covers routes no probe asks for. Measured 2026-12-31 on #2512, 1 line of
// README.md: 14 CI jobs and 541 runner-seconds, for a commit whose hash equals
// its parent's.
//
// The TYPE in a pull request's title says which questions are worth asking of
// a site that did move: a feature is allowed to grow. It never says whether the
// site moved, because titles are bad at that. Of the 36 merges before
// 2026-12-31, rolls aside, 10 of 12 chores moved a served byte and 2 of 3 feats
// didn't. So a type can drop an advisory job and can't drop validate.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { servedHash } from "./changed-pages.ts";

export type Advisory = "controls" | "cpu-sweep" | "browser-check" | "act-check" | "routes-remote" | "wire-size";
/** ci.yml's job ids, plus `wire-size`, the byte comparison in perf-diff.yml. */
export type Job = "validate" | Advisory;
export type Plan = { skip: Job[]; why: string };

/** The jobs that read the served site. */
const PAGES: Job[] = ["cpu-sweep", "browser-check", "act-check", "routes-remote"];

type Policy = {
  /** Questions this type already answers. */
  skip: Advisory[];
  /** Where the type's claim holds. A diff that leaves it gets every job. */
  within?: RegExp;
  why: string;
};

/**
 * One row per `type:` label in config/infra.json. An empty `skip` is a
 * decision too: that type claims nothing a job can take on trust. A pull
 * request only; a push to main, the commit that ships, ignores the title.
 */
export const TYPES: Record<string, Policy> = {
  feat: { skip: ["wire-size"], why: "a feature is expected to add bytes" },
  docs: {
    skip: ["wire-size", "cpu-sweep"],
    within: /^(src\/(pages|content)|docs)\/|\.md$/,
    why: "copy costs what it says and no Worker code runs differently",
  },
  perf: { skip: [], why: "it claims a cost moved, so every cost gets read" },
  fix: { skip: [], why: "growth or a slower route would be a side effect" },
  refactor: { skip: [], why: "it claims the same behaviour, which the jobs test" },
  build: { skip: [], why: "it changes what every page is made of" },
  chore: { skip: [], why: "10 of 12 moved a served byte" },
  test: { skip: [], why: "the bytes already excuse it when it only touches tests" },
  ci: { skip: [], why: "the bytes already excuse it, unless it changes the jobs" },
};

/** `feat` for "feat(lens)!: ...", or null for a title with no declared type. */
export function typeOf(title: string): string | null {
  const type = /^([a-z]+)(\([^)]*\))?!?:/.exec(title)?.[1];
  return type !== undefined && Object.hasOwn(TYPES, type) ? type : null;
}

/** What the title's type lets this diff skip. */
export function typeSkips(title: string, changed: readonly string[]): { skip: Advisory[]; why: string } {
  const type = typeOf(title);
  if (type === null) return { skip: [], why: "the title names no type" };
  const { skip, within, why } = TYPES[type];
  const outside = within && changed.find((f) => !within.test(f));
  return outside === undefined ? { skip, why: `${type}: ${why}` } : { skip: [], why: `${type} doesn't cover ${outside}` };
}

/**
 * A dictionary roll: copies of bytes production already serves. Until
 * 2026-12-31 the branch name and commit title claimed it and validate held the
 * claim to src/dict; the paths say it without a claim.
 */
const ROLL = /^src\/dict\//;
const ROLL_SKIPS: Job[] = ["cpu-sweep", "controls", "browser-check", "act-check"];

/**
 * Prose that only PROSE_CONTRACTS open, read off test-inputs.yml's trace of
 * 38f60ead on 2026-12-31. docs/ stays out: the build reads GOTCHAS.md and
 * MAINTENANCE.md, and other contracts read the rest. So does CLAUDE.md, which
 * has a contract of its own.
 */
const PROSE = /^(?!src\/|public\/|tools\/)(.*\/)?README\.md$|^REVIEW\.md$|^LICENSE(-CONTENT)?$/;

/** The two contracts that scan every tracked text file. About 1 s, so the gate runs them before it skips the suite. */
export const PROSE_CONTRACTS = [
  "./tools/tests/contract-a-renamed-file-is-cited-by-its-new-name.test.ts",
  "./tools/tests/contract-no-source-file-carries-a-bidi-control.test.ts",
];

/**
 * Paths that settle the answer without a build. A page or Worker source nearly
 * always moves a byte. The rest change how CI reads the site, or what both
 * sides are built with, and leave the bytes alone.
 */
const RUN_ALL = [
  /^src\/(?!(.*\/)?tests\/)/,
  /^public\//,
  /^tools\/lib\/(?!controls\/)/,
  /^tools\/(build|check-browser|check-interactions|check-routes-preview|cpu-sweep-workerd|served-gate|verify-routes)\.ts$/,
  /^config\//,
  /^\.github\//,
  /^(package\.json|bun\.lock|bunfig\.toml)$/,
];

/** Why every job runs whatever the bytes say, or null when the build should decide. */
export function runAll(changed: readonly string[]): string | null {
  if (!changed.length) return "the diff is empty, so there is nothing to judge";
  const file = changed.find((f) => RUN_ALL.some((re) => re.test(f)));
  return file === undefined ? null : `${file} can move the site or how CI reads it`;
}

/** `edited`: the changed paths that exist on both sides, since adding or removing a file can move a check that lists the tree. */
export function plan(o: { changed: readonly string[]; edited: readonly string[]; identical: boolean; title: string }): Plan {
  const { changed, edited, identical, title } = o;
  if (changed.length && changed.every((f) => ROLL.test(f)))
    return { skip: ROLL_SKIPS, why: "only src/dict changed, and it holds copies of bytes production serves" };
  const all = runAll(changed);
  if (all !== null || !identical) {
    const type = typeSkips(title, changed);
    return { skip: type.skip, why: `${all ?? "it serves bytes its base doesn't"}; ${type.why}` };
  }
  const other = changed.find((f) => !PROSE.test(f) || !edited.includes(f));
  return other === undefined
    ? { skip: [...PAGES, "validate", "controls"], why: "every served byte matches, and only prose changed" }
    : { skip: PAGES, why: `every served byte matches, but a check may read ${other}` };
}

/** Build `ref` in a worktree beside `root`, each with its own lockfile, and compare what the two serve. */
export async function servesLike(root: string, ref: string): Promise<boolean> {
  const dir = mkdtempSync(join(tmpdir(), "served-base-"));
  const build = async (cwd: string, steps: string[][]) => {
    for (const [cmd, ...args] of steps)
      await new Promise<void>((resolve, reject) => {
        const child = spawn(cmd, args, { cwd, stdio: ["ignore", "ignore", "inherit"] });
        child.on("error", reject);
        child.on("exit", (code) => (code === 0 ? resolve() : reject(new Error(`${cmd} ${args.join(" ")} exited ${code} in ${cwd}`))));
      });
  };
  try {
    const added = spawnSync("git", ["worktree", "add", "--detach", dir, ref], { cwd: root, encoding: "utf8" });
    if (added.status !== 0) throw new Error(`git worktree add ${ref} failed: ${added.stderr}`);
    // allSettled, so a failed side can't delete the tree the other still builds in.
    const sides = await Promise.allSettled([
      build(dir, [
        ["bun", "install", "--frozen-lockfile"],
        ["bun", "run", "build"],
      ]),
      build(root, [["bun", "run", "build"]]),
    ]);
    for (const side of sides) if (side.status === "rejected") throw side.reason;
    return servedHash(dir) === servedHash(root);
  } finally {
    if (existsSync(join(dir, ".git"))) spawnSync("git", ["worktree", "remove", "--force", dir], { cwd: root });
    rmSync(dir, { recursive: true, force: true });
  }
}
