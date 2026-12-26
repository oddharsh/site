// Which manifest pages a change can reach, from the paths it touched. A path
// this can't place reaches every page, so a miss costs a full sweep and never
// a skipped page. browser:check and act:check read it under `--changed`.
//
// A page reaches its readings through three kinds of file: its own document in
// src/pages/, and the client scripts and stylesheets it names, directly or
// through another one that imports them. Anything the Worker renders or names
// (src/worker/, the build, the pipelines) can reach any page.

import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { servedHash, servesSameDocument } from "./changed-pages.ts";
import { bootSite } from "./workerd-boot.ts";

/** Paths whose change can't move a page the local harness serves. */
const INERT = [
  /^docs\//,
  // Repo tooling, except the build, which shapes every page. A check's own
  // script and budget move only its reading, so INSTRUMENT names them per check.
  /^tools\/(?!build\.ts$|lib\/)/,
  /^config\/(ts-baseline|derivations|infra|tools|browser-budget|interaction-budget)\.json$/,
  /^(rust-toolchain\.toml|\.cargo\/)/,
  /^[^/]+\.md$/,
  /^\.claude\//,
  // Deployed on their own; the harness boots only the site and counter.
  /^(cf-garage|lwe-ask|lens-reader)\//,
  // ci.yml decides how the check runs, so it stays global.
  /^\.github\/workflows\/(?!ci\.yml$)/,
  /\.d\.ts$/,
];

export type Reach = { all: string } | { pages: string[] };
/** The served diff's answer: why it can't tell, or the pages that differ and whether every served byte matched (lib/changed-pages.ts SERVED). */
type Served = { all: string } | { pages: string[]; identical: boolean };
/** The two checks that read pages in Chrome: browser:check (load) and act:check (operate). */
export type Check = "browser" | "act";

/**
 * Why a change needs every page read by `check` even when no served byte
 * moved, or undefined. The served diff (servedChange, below) compares what
 * the Worker sends; a change to how a check reads a page moves the reading and
 * leaves every byte alone. playwright-core's version is compared separately,
 * from each side's node_modules.
 */
export function rereadsEverything(changed: string[], check: Check, workflow?: { base: string; head: string }): string | undefined {
  const file = changed.find((f) => [...INSTRUMENT[check], ...SHARED].some((re) => re.test(f)) && !(f === WORKFLOW && workflow && sameReading(workflow, check)));
  return file && `${file} changes how pages are read`;
}

const WORKFLOW = ".github/workflows/ci.yml";
/** The ci.yml job that runs each check. */
const JOB: Record<Check, string> = { browser: "browser-check", act: "act-check" };

/**
 * Whether two ci.yml texts run `check` alike: the same check job and the same
 * everything outside `jobs:` (triggers, workflow env, defaults). Twelve of 69
 * PRs from 2026-12-06 12:00 to 12-07 edited ci.yml, and each read every page
 * in all four legs (act: 229 s median against 111 s sampled) though most
 * edited another job. A file with no such job reads as moved.
 */
export function sameReading(workflow: { base: string; head: string }, check: Check): boolean {
  const base = reading(workflow.base, JOB[check]);
  return base !== undefined && base === reading(workflow.head, JOB[check]);
}

/** `yaml` with its comments and every job but `job` cut out, or undefined when it has no such job. */
function reading(yaml: string, job: string): string | undefined {
  const kept: string[] = [];
  let inJobs = false;
  let keep = true;
  let found = false;
  // Comments run nothing, and one above a job header would read as the end of the job before it.
  for (const line of yaml.split("\n").filter((l) => !/^\s*#/.test(l))) {
    if (/^\S/.test(line)) {
      inJobs = line === "jobs:";
      keep = true;
    } else if (inJobs && /^ {2}[\w-]+:\s*$/.test(line)) {
      keep = line.trim() === `${job}:`;
      found ||= keep;
    }
    if (keep) kept.push(line);
  }
  return found ? kept.join("\n") : undefined;
}

/** Each check's script and the budget of exceptions it reads against. */
const INSTRUMENT: Record<Check, RegExp[]> = {
  browser: [/^tools\/check-browser\.ts$/, /^config\/browser-budget\.json$/],
  act: [/^tools\/check-interactions\.ts$/, /^config\/interaction-budget\.json$/],
};

const SHARED = [
  // The readings both checks share, and which Chrome takes them.
  /^tools\/lib\/browser-[^/]+\.ts$/,
  // Both checkouts build with the job's one Bun, so a pin bump serves no
  // different byte under the diff even when it would in production.
  /^config\/bun-pin\.json$/,
  // The flags the check runs with: its own job and the workflow's top level
  // (sameReading), not an edit to another job.
  /^\.github\/workflows\/ci\.yml$/,
  // Both sides of the served diff boot through this checkout's copies, so a
  // change to how workerd serves the site moves both sides alike.
  /^tools\/lib\/workerd-(boot|serve)\.ts$/,
];

/**
 * Sources that move only what the rows browser:check seeds (lib/worst-case.ts)
 * render, and the pages that draw those rows. The served diff boots both
 * sides with empty D1, where such a change moves no byte (gotcha 97).
 * act:check seeds nothing, so it has none.
 */
const SEEDED: Record<Check, [RegExp, string[]][]> = {
  browser: [
    [/^tools\/lib\/worst-case\.ts$/, ["/guestbook", "/serendipity"]],
    [/^serendipity\//, ["/serendipity"]],
    [/^src\/worker\/guestbook\.ts$/, ["/guestbook"]],
  ],
  act: [],
};

/** The pages whose seeded rows `changed` can redraw. */
export function seededPages(changed: string[], check: Check): string[] {
  const pages = SEEDED[check].flatMap(([re, reached]) => (changed.some((f) => re.test(f)) ? reached : []));
  return [...new Set(pages)].sort();
}

/** /lwe/dac for src/pages/lwe/dac.html, /lwe for src/pages/lwe/index.html. */
export function pageOf(file: string): string {
  const path = file.replace(/^src\/pages/, "").replace(/(\/index)?\.html$/, "");
  return path || "/";
}

/** The URL a client script or stylesheet is served at: src/client/lwe/ask.ts is /lwe/ask.js. */
function servedAt(file: string): string {
  return file.replace(/^src\/(client|styles)/, "").replace(/\.ts$/, ".js");
}

/**
 * `changed`: repo paths the change touched. `sources`: every file under src/
 * with its text, which is where a page, script or stylesheet names another.
 */
export function reach(changed: string[], sources: Map<string, string>): Reach {
  const pages = new Set<string>();
  for (const file of changed) {
    if (INERT.some((re) => re.test(file))) continue;
    if (/^src\/pages\/.*\.html$/.test(file)) {
      pages.add(pageOf(file));
      continue;
    }
    if (!/^src\/(client|styles)\//.test(file)) return { all: `${file} can reach any page` };
    // Walk from the changed asset out to the pages that load it.
    const seen = new Set([file]);
    for (const asset of seen) {
      const base = asset.slice(asset.lastIndexOf("/") + 1);
      const names = [servedAt(asset), `/${base}"`, `/${base}'`, `"${base}"`, `'${base}'`];
      let named = false;
      for (const [path, text] of sources) {
        if (path === asset || !names.some((n) => text.includes(n))) continue;
        named = true;
        if (path.startsWith("src/pages/")) pages.add(pageOf(path));
        else if (/^src\/(client|styles)\//.test(path)) seen.add(path);
        else return { all: `${path} names ${asset}` };
      }
      // Nothing names it, so something loads it by a name this can't see.
      if (!named) return { all: `nothing under src/ names ${asset}` };
    }
  }
  return { pages: [...pages].sort() };
}

/**
 * The pages of `every` a diff against `ref` reaches, and with `sample` = n one
 * in n of the rest, so a reach the map can't see is still read every few PRs.
 * The slice turns with HEAD, which in a PR's CI is the merge commit and moves
 * on every push. A push to main passes no `--changed` and reads every page.
 */
export async function changedPages(options: { root: string; ref: string; sample: string | undefined; every: string[]; check: Check }): Promise<string[]> {
  const { root, ref, every, check } = options;
  const name = `${check}:check`;
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).split("\n").filter(Boolean);
  const n = options.sample === undefined ? 0 : Number(options.sample);
  if (!Number.isInteger(n) || n < 0) throw new Error(`--sample takes a whole number, got ${options.sample}`);
  const changed = [...git("diff", "--name-only", ref), ...git("ls-files", "--others", "--exclude-standard")];
  // A change to the check moves the reading without moving a byte, so neither
  // the map nor the served diff can see it.
  const workflow = changed.includes(WORKFLOW)
    ? { base: execFileSync("git", ["show", `${ref}:${WORKFLOW}`], { cwd: root, encoding: "utf8" }), head: readFileSync(root + WORKFLOW, "utf8") }
    : undefined;
  const instrument = rereadsEverything(changed, check, workflow);
  if (instrument !== undefined) {
    console.log(`${name}: every page, since ${instrument}`);
    return every;
  }
  const sources = new Map(git("ls-files", "--cached", "--others", "--exclude-standard", "src").map((f) => [f, readFileSync(root + f, "utf8")]));
  let reached = reach(changed, sources);
  let identical = false;
  if ("all" in reached) {
    // The map gave up, so ask what the Worker serves differently.
    const start = performance.now();
    const served = await servedChange(root, ref, every, name);
    const took = `${((performance.now() - start) / 1000).toFixed(0)} s`;
    if ("all" in served) {
      console.log(`${name}: every page, since ${reached.all} and ${served.all}`);
      return every;
    }
    console.log(
      `${name}: ${reached.all}; ${served.pages.length} page(s) serve different bytes than ${ref}${served.identical ? ", and every served byte matches" : ""} (diffed in ${took})`,
    );
    reached = { pages: served.pages };
    identical = served.identical;
  }
  const seeded = seededPages(changed, check).filter((p) => every.includes(p) && !reached.pages.includes(p));
  if (seeded.length) console.log(`${name}: ${seeded.join(", ")} draw seeded rows the change can move`);
  const pages = [...reached.pages, ...seeded];
  const turn = n && parseInt(git("rev-parse", "HEAD")[0].slice(0, 8), 16) % n;
  const others = sampled({ every, pages, n, turn, identical });
  console.log(
    `${name}: ${changed.length} changed file(s) reach ${pages.join(", ") || "no page"}; sampling ${others.length} more${identical ? `, since ${ref} serves the same bytes` : n ? ` (slice ${turn + 1} of ${n})` : ""}`,
  );
  return [...every.filter((p) => pages.includes(p)), ...others];
}

/**
 * The 1-in-n slice of the pages no change reaches. It exists for a reach the
 * map and the per-page diff can't see, such as a Worker route a page fetches
 * after load. When every served byte matches the base (`identical`), there is
 * no such reach: each page reads as it does on main, whose push run reads them
 * all. 66 of 109 PRs before 2026-12-07 served identical assets, pages and
 * Worker, and paid about 50 s per leg for the slice (gotcha 132). Identical
 * bytes alone, and never "no page changed": a Worker change behind a fetch
 * changes no document.
 */
export function sampled(o: { every: string[]; pages: string[]; n: number; turn: number; identical: boolean }): string[] {
  if (!o.n || o.identical) return [];
  return o.every.filter((p) => !o.pages.includes(p)).filter((_, i) => i % o.n === o.turn);
}

/**
 * Seconds act:check spent on each page, three at a time on a 4-vCPU runner
 * (2026-12-26, the 76 pages summing 683 s). Only the ones over 10 s are
 * named; the rest average 2. A wrong or missing entry skews the split and
 * nothing else.
 */
const ACT_SECONDS: Readonly<Record<string, number>> = {
  "/access": 70,
  "/lens": 68,
  "/garage/horizon": 66,
  "/coffee": 57,
  "/garage/html-over-js": 51,
  "/restore": 50,
  "/dotfiles": 49,
  "/lwe/vigenere": 37,
  "/garage/controls": 23,
  "/lwe/dac": 21,
  "/lwe/smoothing": 12,
  "/garage/ranges": 11,
};

/**
 * The pages shard `of` of `count` operates, 1 to `count`: each page, slowest
 * first, goes to the shard with the least so far, so every page lands in
 * exactly one. A shard keeps that order, so its long pages start first and
 * none runs alone at the end.
 */
export function pageShard(pages: readonly string[], of: number, count: number): string[] {
  const seconds = (page: string) => ACT_SECONDS[page] ?? 2;
  const loads = new Array<number>(count).fill(0);
  return [...pages]
    .sort((a, b) => seconds(b) - seconds(a))
    .filter((page) => {
      const i = loads.indexOf(Math.min(...loads));
      loads[i] += seconds(page);
      return i + 1 === of;
    });
}

/**
 * The pages whose served document differs between `ref` and this checkout
 * (lib/changed-pages.ts), or why that can't be told. `ref` is built in a
 * throwaway worktree with its own lockfile, so a dependency bump is compared as
 * it would ship. Both sides boot in bare workerd through this checkout's
 * lib/workerd-boot.ts, which reads each checkout's own config, wrangler and
 * pinned workerd, as paint:diff boots its base; the Bun binary is the one thing
 * both sides share.
 */
async function servedChange(root: string, ref: string, every: string[], name: string): Promise<Served> {
  // Where the diff's time goes, per phase, so a cut to it can be sized from CI
  // logs first (2026-12-07: the whole diff is 20-28 s a leg, its split unknown).
  const t0 = performance.now();
  const since = (t: number) => `${((performance.now() - t) / 1000).toFixed(1)} s`;
  const phases: string[] = [];
  const dir = mkdtempSync(join(tmpdir(), "served-"));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, stdio: "ignore" });
  try {
    git("worktree", "add", "--detach", dir, ref);
    execFileSync("bun", ["install", "--frozen-lockfile"], { cwd: dir, stdio: "ignore" });
    phases.push(`base checkout and install ${since(t0)}`);
    const playwright = (at: string) => JSON.parse(readFileSync(`${at}/node_modules/playwright-core/package.json`, "utf8")).version;
    if (playwright(dir) !== playwright(root)) return { all: `playwright-core moved from ${playwright(dir)} to ${playwright(root)}` };
    // allSettled: a side that failed to boot must not leave the other's workerd
    // running under the check that carries on reading every page.
    const t1 = performance.now();
    const timed = async <T>(label: string, p: Promise<T>) => {
      const v = await p;
      phases.push(`${label} boot ${since(t1)}`);
      return v;
    };
    const [base, head] = await Promise.allSettled([timed("base", bootSite({ root: dir, seed: false })), timed("head", bootSite({ root, seed: false }))]);
    const stopBooted = () => Promise.all([base, head].flatMap((boot) => (boot.status === "fulfilled" ? [boot.value.stop()] : [])));
    if (base.status === "rejected") {
      await stopBooted();
      throw base.reason;
    }
    if (head.status === "rejected") {
      await stopBooted();
      throw head.reason;
    }
    const [before, after] = [base.value, head.value];
    try {
      const t2 = performance.now();
      const pages: string[] = [];
      for (const path of every) if (!(await servesSameDocument(before.url, after.url, path))) pages.push(path);
      phases.push(`${every.length} pages compared ${since(t2)}`);
      const t3 = performance.now();
      // bootSite's dry run built each checkout's .build/, so the whole tree can be compared too.
      const identical = servedHash(dir) === servedHash(root);
      phases.push(`trees hashed ${since(t3)}`);
      return { pages, identical };
    } finally {
      await Promise.all([before.stop(), after.stop()]);
    }
  } catch (e) {
    return { all: `the served diff failed (${e instanceof Error ? e.message.split("\n")[0] : e})` };
  } finally {
    if (existsSync(`${dir}/.git`)) git("worktree", "remove", "--force", dir);
    rmSync(dir, { recursive: true, force: true });
    console.log(`${name}: served diff took ${phases.join(", ")}; ${since(t0)} in all`);
  }
}
