// controls.ts: the defect each guard exists to catch, written down so it can be
// planted again.
//
// Every check in this repo makes two claims: it passes on a good tree, and it
// fails on the defect it guards. `validate` re-tests the first claim on every
// PR. The second was tested once, by hand, in the PR that added the check (20
// commit bodies carry a "Controls:" paragraph), and never again. Checks drift
// blind in between: invariant 8c walked 0 of 39 pages for 60 days, the
// conflict-marker scan read 0 of serendipity's 3 files for 55, and the
// taskbar-floor check compared nothing for a day while every build printed a
// warning (gotchas 79 and 80). Each was found by luck (gotcha 90).
//
// A control is that hand-run proof made permanent: a mutation that plants the
// defect, the check that must catch it, and the words it must say when it
// does. `bun run controls` plants each one in a copy-on-write clone of the tree
// (never the tree itself; other sessions work in it) and fails if a check
// passes with its defect in place. contract-controls-still-apply runs in
// `validate` and fails when a mutation's anchor text has moved, so a refactor
// that strands a control has to update it in the same PR.
//
// Adding one: write it as its own file, tools/lib/controls/<id>.ts, exporting
// `control` (a ControlFile). Write the edit that reintroduces the bug, run
// `bun run controls -- <id>`, and copy the line the check prints into `expect`.
// Controls used to share one array in this file, and every one appended collided
// with the others: on 2026-12-02 and 03 the property-test PRs needed 6 conflict
// merges here. A file per control adds a path no other PR touches.
// An `expect` that matches any failure is a control that can't tell a crash
// from a catch, so quote the check's own words.

import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { suiteFiles } from "./test-roots.ts";

export type Mutation =
  /** Replace `find` with `replace`. `find` must occur exactly once. */
  | { file: string; find: string; replace: string }
  /** Create `file` (it must not exist yet). The runner marks it
   *  intent-to-add, the way CI sees it committed; `untracked` leaves it out
   *  of the index, the way a local run sees it before `git add` (gotcha 91). */
  | { file: string; create: string; untracked?: boolean };

export interface Control {
  /** kebab-case, unique; the CLI filters on substrings of it */
  id: string;
  /** the defect, in one sentence */
  plants: string;
  /** the gotcha this guards, when there is one */
  gotcha?: number;
  mutations: Mutation[];
  /** the check, as argv, run from the clone's root */
  run: string[];
  /** must match the failing check's combined output */
  expect: RegExp;
}

/**
 * Plant `c`'s mutations under `root`, or with `dryRun` only report the ones
 * that no longer apply. Returns the problems; an empty list means every anchor
 * matched exactly once and every file to create was absent.
 */
export function plant(root: string, c: Control, dryRun = false): string[] {
  const problems: string[] = [];
  for (const m of c.mutations) {
    const path = join(root, m.file);
    if ("create" in m) {
      if (existsSync(path)) problems.push(`${m.file} already exists, so creating it plants nothing`);
      else if (!dryRun) writeFileSync(path, m.create);
      continue;
    }
    if (!existsSync(path)) {
      problems.push(`${m.file} is gone`);
      continue;
    }
    const text = readFileSync(path, "utf8");
    const n = text.split(m.find).length - 1;
    if (n !== 1) problems.push(`${m.file} holds the anchor ${n} times (wants 1): ${JSON.stringify(m.find.slice(0, 60))}`);
    else if (!dryRun)
      writeFileSync(
        path,
        text.replace(m.find, () => m.replace),
      );
  }
  return problems;
}

export const BUILD = ["bun", "tools/build.ts"];
// By name, wherever in the suite the file lives (tools/tests/ or a tests/ beside its module).
const SUITE = suiteFiles(fileURLToPath(new URL("../../", import.meta.url)));
const contract = (name: string) => {
  const file = SUITE.find((rel) => rel.endsWith(`/${name}.test.ts`));
  if (!file) throw new Error(`no contract test named ${name}`);
  return ["bun", "test", "--preload", "./tools/lib/no-network.ts", "--timeout=30000", `./${file}`];
};

// The suite as validate runs it on a pull request: narrowed by the traced input
// map at test-inputs.json (gotcha 111), or whole when there is none. It leaves
// out CI's --sample 5 on purpose: a sampled file could run the planted test by
// luck, 1 push in 5, and hide a selector that missed it.
const NARROWED = ["bun", "tools/test-inputs.ts", "run", "--map", "test-inputs.json"];

/**
 * Checks whose baseline validate already proves on the same commit, each with
 * the `run:` lines in validate's job that prove it. A baseline exists so a red
 * check's controls don't read as caught; when validate is red the PR can't
 * merge and production doesn't promote, so these verdicts don't matter then.
 * On PR 2080's run (2026-12-06) these five were 116 s of the 324 s serial
 * baseline phase. Only in GitHub Actions: a local run has no
 * validate beside it. perf-budget's dry-run deploy runs tools/build.ts, and
 * --prebuilt boots that same bundle; validate's suite is NARROWED plus
 * --sample 5, a superset. contract-controls-skip-only-what-validate-runs
 * fails when validate drops one of these lines (gotcha 130).
 */
export const PROVEN_BY_VALIDATE: ReadonlyMap<string, readonly string[]> = new Map([
  [NARROWED.join(" "), ["bun tools/test-inputs.ts run --map test-inputs.json --sample 5"]],
  [
    "sh -c bun run perf-budget && bun run routes:check",
    ["bun run perf-budget", "bun run routes:check --prebuilt .cloudflare/output/v1/workers/default/bundle"],
  ],
  [BUILD.join(" "), ["bun run perf-budget"]],
  ["bun run typecheck", ["bun run typecheck"]],
]);

/** The legs of ci.yml's browser-check matrix, as `viewport engine`. */
export const BROWSER_LEGS = ["phone chromium", "desktop chromium", "phone webkit"];

/**
 * The ci.yml job that reads this check's page on the same commit when nothing
 * narrows the run, or null. browser-check and act-check read every page on a
 * push, and a control's check is one of those readings with `--only`, so its
 * baseline is a second one. On main's run 51978016031 (2026-12-26) 11 of them
 * took 432 s of the two shards' 573 s of serial baselines. Those jobs hold up
 * no release, so a red one shows on the commit rather than blocking it. A pull
 * request reads a sample of the pages, so nothing here holds there. Any flag
 * this doesn't know reads as unproven.
 */
export function provenByPageJob(run: readonly string[]): "browser-check" | "act-check" | null {
  const [bun, script, ...rest] = run;
  if (bun !== "bun" || rest.length % 2) return null;
  const flags = new Map(Array.from({ length: rest.length / 2 }, (_, i) => [rest[2 * i], rest[2 * i + 1]] as const));
  if (!flags.delete("--only")) return null;
  if (script === "tools/check-interactions.ts") {
    flags.delete("--control");
    return flags.size ? null : "act-check";
  }
  if (script !== "tools/check-browser.ts") return null;
  const leg = `${flags.get("--viewport")} ${flags.get("--engine") ?? "chromium"}`;
  flags.delete("--viewport");
  flags.delete("--engine");
  return flags.size === 0 && BROWSER_LEGS.includes(leg) ? "browser-check" : null;
}

/** What a control file gets handed, so it imports only types from this module:
 *  a runtime import back here would be a cycle through the top-level await below. */
export interface ControlKit {
  contract: typeof contract;
  BUILD: string[];
  NARROWED: string[];
}
export type ControlFile = (kit: ControlKit) => Control;

const FILED_DIR = new URL("./controls/", import.meta.url);
const filed = await Promise.all(
  readdirSync(FILED_DIR)
    .filter((name) => name.endsWith(".ts"))
    .sort()
    .map(async (name) => {
      const module: { control?: ControlFile } = await import(new URL(name, FILED_DIR).href);
      if (!module.control) throw new Error(`tools/lib/controls/${name} exports no \`control\``);
      const c = module.control({ contract, BUILD, NARROWED });
      // The file name is the id, so the filesystem keeps ids unique and `ls` finds one.
      if (`${c.id}.ts` !== name) throw new Error(`tools/lib/controls/${name} holds the control ${c.id}; name the file ${c.id}.ts`);
      return c;
    }),
);

// Sorted by id, which is the file name. Groups that shared a note when they
// sat side by side in one array keep it in their first file; the others point there.
export const CONTROLS: Control[] = filed;

/** The tools that launch Playwright's own chromium-headless-shell (diffChannel in browser-channel.ts). */
export const SHELL_TOOLS = ["tools/check-minify-diff.ts", "tools/paint-diff.ts", "tools/parity-diff.ts"];

/**
 * The Playwright browsers these controls launch, for ci.yml to install. Chrome
 * is left out because the runner image ships it. WebKit's system packages are
 * 27 s of a controls shard, and 1 control reads a page in it. A control that
 * launches one some other way fails its baseline ("Executable doesn't exist"),
 * or reads WRONG REASON where a push skips that baseline, so a gap is a red job.
 */
export function browsersFor(controls: readonly Control[]): string[] {
  const runs = controls.map((c) => c.run.join(" "));
  return [
    ...(runs.some((run) => SHELL_TOOLS.some((tool) => run.includes(tool))) ? ["chromium-headless-shell"] : []),
    ...(runs.some((run) => run.includes("--engine webkit")) ? ["webkit"] : []),
  ];
}

/** The runner itself: a change here can move every verdict. */
const RUNNER = ["tools/controls.ts", "tools/lib/controls.ts", "tools/lib/clone-tree.ts"];

/**
 * The controls a diff can move: every one when it touches the runner, else
 * each whose own file, check file (a path in its `run`) or planted file it
 * touches. A pull request plants only these (`--changed=<ref>`); a push plants
 * all of them. Over the 42 PRs from 2026-12-04 to 12-07, this kept 15% of the
 * PR controls work and planted nothing on 9. A check named by a package
 * script (`bun run routes:check`) is reached only through what it plants.
 */
export function reached(controls: readonly Control[], changed: readonly string[]): Control[] {
  const files = new Set(changed);
  if (RUNNER.some((f) => files.has(f))) return [...controls];
  return controls.filter(
    (c) => files.has(`tools/lib/controls/${c.id}.ts`) || c.run.some((arg) => files.has(arg.replace(/^\.\//, ""))) || c.mutations.some((m) => files.has(m.file)),
  );
}

// slowControls: written by `bun run controls:fit`, so rerun that rather than
// editing it. Seconds on a CI runner: the check's unplanted baseline, then the
// planted run. A control gets an entry where estimate()'s default is off by 5 s
// or more once the planted run is divided by the 4 that run at once. Medians of
// the 6 main pushes before run 50548734955 (2026-12-19); on that run, held out
// of the fit, the 2 shards differ by 4 s (408 s against 404 s).
export type Timings = Readonly<Record<string, readonly [baseline: number, mutation: number]>>;
export const slowControls: Timings = {
  "access-select-as-wide-as-its-option": [30, 47],
  "act-check-a-button-that-throws-at-the-default": [39, 63],
  "act-check-credits-the-window-raise": [32, 55],
  "build-memo-key-forgets-an-input": [30, 123],
  "chunks-drop-zone-takes-no-focus": [32, 63],
  "coffee-availability-answers-503-with-slots": [0, 129],
  "cut-grid-item-in-a-clipping-fold": [28, 46],
  "guestbook-entry-text-unwrapped": [34, 57],
  "hit-retries-a-lost-do-reply": [27, 5],
  "inbox-mail-prints-the-author-unescaped": [0, 97],
  "lwe-messages-paint-at-a-stand-in-size": [29, 52],
  "minify-diff-reads-a-running-page-clock": [24, 50],
  "minify-diff-walks-an-empty-event-pool": [54, 95],
  "minify-pick-key-ignores-annotations": [5, 13],
  "minify-pick-keys-on-raw-source": [5, 1],
  "origin-trial-stamped-on-the-wrong-type": [0, 40],
  "prose-pre-stops-scrolling-itself": [28, 47],
  "round-trip-output-loses-its-reserved-height": [25, 44],
  "run-error-echoes-the-command-unescaped": [0, 97],
  "sanitizer-button-throws-when-pressed": [92, 116],
  "sanitizer-demo-parses-on-load": [26, 40],
  "served-shell-unminified": [0, 43],
  "shift-reading-skips-recent-input": [28, 44],
  "taste-scan-drops-the-shell-roots": [2, 23],
  "workerd-serve-cross-script-unbound": [0, 38],
  "workerd-serve-gap-undeclared": [0, 37],
};

export function estimate(c: Control, table: Timings = slowControls): readonly [number, number] {
  return table[c.id] ?? (c.run.includes("test") ? [0, 1] : [1, 2]);
}

/** What each check costs a shard: its baseline once, none when another job
 *  already ran it, plus each of its controls' planted runs divided by the 4 at once. */
export function checkCosts(controls: readonly Control[], seconds: (c: Control) => readonly [number, number]): Map<string, number> {
  const cost = new Map<string, number>();
  for (const c of controls) {
    const check = c.run.join(" ");
    const [baseline, mutation] = seconds(c);
    const serial = PROVEN_BY_VALIDATE.has(check) || provenByPageJob(c.run) ? 0 : baseline;
    cost.set(check, (cost.get(check) ?? serial) + mutation / 4);
  }
  return cost;
}

// Baselines are serial, then CI runs four mutations at once. Pack whole
// checks by estimated wall time and start the longest mutations first.
export function shard(controls: readonly Control[], of: number, count: number, table: Timings = slowControls): Control[] {
  if (count === 1) return [...controls];
  const cost = checkCosts(controls, (c) => estimate(c, table));
  const loads = new Array<number>(count).fill(0);
  const owner = new Map<string, number>();
  for (const [check, w] of [...cost].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))) {
    const i = loads.indexOf(Math.min(...loads));
    loads[i] += w;
    owner.set(check, i + 1);
  }
  return controls.filter((c) => owner.get(c.run.join(" ")) === of).sort((a, b) => estimate(b, table)[1] - estimate(a, table)[1]);
}
