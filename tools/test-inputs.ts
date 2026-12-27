// Which contract test files a change can reach, from the files each one
// actually opened.
//
// `bun test --changed` follows imports, and this suite reads most of what it
// checks with readFileSync: docs, configs, pages, workflows. So `trace` runs
// each test file alone under strace (Linux) and records every repo path it
// opened, stat'ed or listed, and `select` runs a file again only when a changed
// path is one of those, or sits in a directory it listed. The same idea as
// Dagger's function cache, keyed on traced reads instead of declared inputs.
//
// A trace shows the paths this commit's code took. A read behind a branch the
// trace never took is invisible, so main and the nightly run everything.
// Files a trace can't map (it read .git, an untracked file, or failed under
// strace) always run, and so does every file when the map is missing or a
// global input changed.
//
//   bun tools/test-inputs.ts trace --out map.json          Linux, strace on PATH
//   bun tools/test-inputs.ts select --map map.json --why   files to run, one a line
//   bun tools/test-inputs.ts run --map map.json            the suite, narrowed
//   bun tools/test-inputs.ts run --since-last-run          the local loop
//   bun tools/test-inputs.ts run --map map.json --sample 5  and 1 in 5 of the files it would skip
//
// `run` is validate's suite step. With no map (a push to main restores none),
// or a map whose commit can't be fetched, or a global change, it runs the
// whole suite exactly as `bun run test` does. Locally it reads the working
// tree, untracked files included, so it shows what CI would run for an edit.
//
// `--since-last-run` is the local loop, after Vitest 5.1's flag of that name.
// It diffs the working tree against the tree of this worktree's last green
// `run --since-last-run`, so an edit reruns only what it reaches since you
// last saw green, and a red run reruns until it passes because the baseline
// only moves on exit 0. The baseline is a git tree, so the diff compares
// content where Vitest compares mtimes. With no baseline it falls back to the
// map's commit. With no `--map` it reads one map all of this repo's worktrees
// share, in the common git dir, and fetches it when it's missing or a day old
// (sharedMap below).

import { execFileSync, spawn, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, lstatSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { asRecord } from "../src/worker/lib/parse.ts";
import { splitTestScript, suiteFiles } from "./lib/test-roots.ts";

const ROOT = process.cwd();

/**
 * A changed path here can move every test through how the suite runs rather
 * than what a test reads: the runner, its toolchain pins, and this selector.
 * Other workflow files are ordinary inputs, since the tests that read them are
 * traced reading them. bun.lock is global only when the caller can't say which
 * packages it moved.
 */
export const GLOBAL = [
  /^\.github\/workflows\/ci\.yml$/,
  /^\.github\/actions\//,
  /^\.github\/install-bun\.sh$/,
  /^config\/bun-pin\.json$/,
  /^\.node-version$/,
  /^rust-toolchain\.toml$/,
  /^tools\/test-inputs\.ts$/,
];

// Outputs the suite reads but git doesn't hold. A read of one stands for the
// inputs of the step that wrote it, traced as its own entry.
export const PRODUCERS: Record<string, { dirs: string[]; command: string[] }> = {
  // The build also writes the wrangler configs it derives from cloudflare.config.ts,
  // and perf-budget lays out the Build Output tree cf uploads (lib/build-output.ts).
  "@build": { dirs: [".build", ".cloudflare", ".wrangler.site.jsonc", ".wrangler.site.local.jsonc"], command: ["bun", "run", "perf-budget"] },
  "@types": { dirs: ["config/.generated", "cf-garage/.cloudflare"], command: ["bun", "tools/gen-runtime-types.ts", "--force"] },
};

/**
 * Config the runner reads at startup for every test (`accesses` marks those
 * reads). A change to one runs everything unless `inertConfig` shows the
 * runner can't see it; a test that reads one itself still selects on it
 * (gotcha 126).
 */
export const RUNNER = ["bunfig.toml", "package.json", "tsconfig.json"];

// State a test writes for itself and reads back: wrangler's local dev state,
// and the counter's Build Output tree, which only its contract test lays out here.
const SCRATCH = /(^|\/)\.wrangler(\/|$)|^counter\/\.cloudflare(\/|$)/;

// git calls whose answer depends on which files the tree holds, not on history
// or content: a test that runs only these reruns when a file is added, removed
// or renamed. Anything else git does against this repo makes a test always run.
const TREE_ONLY = [/^ls-files\b/, /^rev-parse --(show-toplevel|show-prefix|git-dir|git-path|is-inside-work-tree)\b/, /^check-ignore\b/];

/**
 * `packages`: what it loaded from node_modules, by package name. `tree`: it
 * lists tracked files through git, so an added, removed or renamed file reruns it.
 */
export type Entry = { reads: string[]; lists: string[]; uses: string[]; packages: string[]; tree?: true; always?: string };
export type InputMap = { commit: string; files: Record<string, Entry> };

/**
 * A path a process touched, or (with `git`) a git call and the directory it
 * ran against. `startup`: the runner touched it before it opened the file under
 * test, which is `bun test` reading its config and discovering test files.
 */
export type Access = { path: string; listed: boolean; missing: boolean; byGit: boolean; git?: string; startup?: true };

const result = (args: string) => / = (-?\d+)(?:<[^>]*>)?(?: (E[A-Z]+))?(?: \(.*\))?$/.exec(args);

/**
 * Every path an strace -f -y log touched. *at calls resolve against their
 * directory fd, and relative paths against the calling process's working
 * directory, followed through fork and chdir from `cwd`.
 *
 * With `anchor`, the absolute path of the file under test, anything the
 * log's first process touches before it opens that file is marked `startup`.
 * That is `bun test` walking the repo for test files: traced 2026-12-02, its
 * main thread listed 200 directories, every one before opening the test
 * file, and every test shared the same 86. It also reads bunfig.toml,
 * package.json and tsconfig.json there, and not again after (traced
 * 2026-12-03). A test's own accesses, and its child processes', come after.
 */
export function accesses(log: string, cwd: string, anchor?: string): Access[] {
  const out: Access[] = [];
  let root: string | undefined,
    starting = anchor !== undefined;
  // A directory per process, shared by the threads that clone with CLONE_FS:
  // libuv's pool threads open what the main thread's chdir pointed at.
  const cwds = new Map<string, { dir: string }>(),
    gits = new Set<string>(),
    pending = new Map<string, (ret: string, errno?: string) => void>(),
    // git calls whose directory waits for the kernel: their `-C` arguments,
    // resolved against the next AT_FDCWD<dir> the same process prints.
    unplaced = new Map<string, { access: Access; moves: string[] }[]>();
  const cwdOf = (pid: string) => {
    let box = cwds.get(pid);
    if (!box) cwds.set(pid, (box = { dir: cwd }));
    return box;
  };
  // The child can run, and chdir, before strace prints the parent's clone returning.
  const forked = (parent: string, child: string, sharesFs: boolean) => {
    if (!cwds.has(child)) cwds.set(child, sharesFs ? cwdOf(parent) : { dir: cwdOf(parent).dir });
    if (gits.has(parent)) gits.add(child);
  };
  for (const line of log.split("\n")) {
    const resumed = /^(\d+)\s+<\.\.\. \w+ resumed>(.*)$/.exec(line);
    if (resumed) {
      const done = result(resumed[2]);
      if (done) pending.get(resumed[1])?.(done[1], done[2]);
      pending.delete(resumed[1]);
      continue;
    }
    const call = /^(\d+)\s+(\w+)\((.*)$/.exec(line);
    if (!call) continue;
    const [, pid, name, args] = call;
    root ??= pid;
    // Run now, or when the call resumes: strace -f splits a call another process interrupts.
    const finish = (fn: (ret: string, errno?: string) => void) => {
      if (args.endsWith("<unfinished ...>")) pending.set(pid, fn);
      else {
        const done = result(args);
        if (done) fn(done[1], done[2]);
      }
    };
    if (/^(clone3?|v?fork)$/.test(name)) {
      finish((ret) => Number(ret) > 0 && forked(pid, ret, args.includes("CLONE_FS")));
      continue;
    }
    if (name === "fchdir") {
      const dir = /^\d+<([^>]+)>/.exec(args);
      if (dir) finish((ret) => ret === "0" && (cwdOf(pid).dir = dir[1]));
      continue;
    }
    if (name === "getdents64") {
      const dir = /^\d+<([^>]+)>/.exec(args);
      if (dir) {
        const listing: Access = { path: dir[1], listed: true, missing: false, byGit: gits.has(pid) };
        if (starting && pid === root) listing.startup = true;
        out.push(listing);
      }
      continue;
    }
    // symlink(target, link) opens nothing at target; the link is the path it touches.
    const operands = /^symlink(at)?$/.test(name) ? args.replace(/^"(?:[^"\\]|\\.)*", /, "") : args;
    const strings = [...operands.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((m) => m[1].replace(/\\(.)/g, "$1"));
    const [raw] = strings;
    if (raw === undefined) continue;
    // -y prints the kernel's cwd after AT_FDCWD. Trust it over the cwd map: a
    // vfork child's call can print before its parent's clone returns, while
    // the map still gives the child the starting directory.
    const dirfd = /^(?:\d+|AT_FDCWD)<([^>]+)>,/.exec(operands);
    // An fd on a socket, pipe or anon inode prints as <socket:[23476]>, which is
    // no path. `fstat` on one (newfstatat(10<socket:[23476]>, "", ...)) read as
    // an untracked file named that at the repo root, so 5 workerd tests and
    // @types ran on every change (map of 2026-12-26).
    if (dirfd && !isAbsolute(dirfd[1])) continue;
    if (dirfd && operands.startsWith("AT_FDCWD<")) {
      cwdOf(pid).dir = dirfd[1];
      for (const { access, moves } of unplaced.get(pid) ?? []) access.path = moves.reduce((at, move) => resolve(at, move), dirfd[1]);
      unplaced.delete(pid);
    }
    const path = isAbsolute(raw) ? raw : join(dirfd ? dirfd[1] : cwdOf(pid).dir, raw);
    if (name === "execve" && path.endsWith("/git")) {
      // argv after argv[0]; `-C dir` moves where it runs, `-c k=v` doesn't.
      const argv = strings.slice(2),
        moves: string[] = [];
      while (argv[0]?.startsWith("-")) {
        const flag = argv.shift();
        if (flag === "-C" && argv[0]) moves.push(argv.shift() ?? "");
        else if (flag === "-c") argv.shift();
      }
      // `git init <dir>` makes the repo it names, wherever it was called from.
      const last = argv.at(-1);
      if (argv[0] === "init" && argv.length > 1 && last && !last.startsWith("-")) moves.push(last);
      // execve prints no directory, and the map can't know this one yet when
      // the child execs before its parent's clone returns: traced 2026-12-04,
      // 6 of 8 runs of contract-remote-photo-workflow under load put a fixture
      // repo's git in this one. The loader's first open, before git's own
      // `-C` chdir, prints where it really runs (gotcha 127).
      finish((ret) => {
        if (ret !== "0") return;
        gits.add(pid);
        const access: Access = {
          path: moves.reduce((at, move) => resolve(at, move), cwdOf(pid).dir),
          listed: false,
          missing: false,
          byGit: true,
          git: argv.join(" "),
        };
        out.push(access);
        unplaced.set(pid, [...(unplaced.get(pid) ?? []), { access, moves }]);
      });
      continue;
    }
    if (name === "chdir") {
      finish((ret) => ret === "0" && (cwdOf(pid).dir = path));
      continue;
    }
    const access: Access = { path, listed: false, missing: false, byGit: gits.has(pid) };
    if (starting && pid === root) access.startup = true;
    out.push(access);
    finish((ret, errno) => {
      access.missing = errno === "ENOENT";
      if (starting && pid === root && path === anchor && name.startsWith("open") && Number(ret) >= 0) starting = false;
    });
  }
  return out;
}

/** The package a node_modules path belongs to: the name after its last node_modules/. */
export function packageOf(rel: string): string | null {
  const names = [...rel.matchAll(/(?:^|\/)node_modules\/((?:@[^/]+\/)?[^/.][^/]*)/g)];
  return names.at(-1)?.[1] ?? null;
}

const within = (root: string, path: string) => {
  const rel = relative(root, path);
  return rel.startsWith("..") || isAbsolute(rel) ? null : rel;
};

/**
 * One test's entry from its accesses. `tracked` holds every path git tracks and
 * every directory above one. git's own reads are judged by the call, not path
 * by path: what `git ls-files` opens under .git says nothing a test can see.
 */
export function entry(found: Access[], tracked: Set<string>, root: string): Entry {
  const reads = new Set<string>(),
    lists = new Set<string>(),
    uses = new Set<string>(),
    packages = new Set<string>();
  let tree = false;
  let always: string | undefined;
  for (const { path, listed, missing, byGit, git, startup } of found) {
    const rel = within(root, path);
    if (git !== undefined) {
      // A git call against a temp repo of the test's own says nothing about this one.
      if (rel === null) continue;
      if (TREE_ONLY.some((t) => t.test(git))) tree = true;
      else always ??= `runs git ${git.split(" ").slice(0, 2).join(" ")}`;
      continue;
    }
    if (byGit || !rel || rel === ".git" || SCRATCH.test(rel)) continue;
    if (/(^|\/)node_modules(\/|$)/.test(rel)) {
      const name = packageOf(rel);
      if (name) packages.add(name);
      continue;
    }
    if (rel.startsWith(".git/")) {
      always ??= "reads .git";
      continue;
    }
    const producer = Object.entries(PRODUCERS).find(([, p]) => p.dirs.some((d) => rel === d || rel.startsWith(`${d}/`)));
    if (producer) {
      uses.add(producer[0]);
      continue;
    }
    // The runner's discovery walk lists the same directories for every test
    // (gotcha 124). A new test file runs as "not in the map" anyway, so the
    // walk says nothing about which tests a change reaches.
    if (listed && startup) continue;
    // The runner reads its own config before the test file, for every test.
    // select() judges a change to one by the part the runner reads (gotcha 126).
    if (startup && RUNNER.includes(rel)) continue;
    if (listed) lists.add(rel);
    else if (tracked.has(rel) || missing) reads.add(rel);
    else always ??= `reads untracked ${rel}`;
  }
  const result: Entry = { reads: [...reads].sort(), lists: [...lists].sort(), uses: [...uses].sort(), packages: [...packages].sort() };
  if (tree) result.tree = true;
  if (always) result.always = always;
  return result;
}

export type Selection = { run: string[]; skip: string[]; why: Record<string, string> };

/**
 * `paths`: every path the change touches (a rename names both). `moved`: the
 * ones it adds, removes or renames, which are all a directory listing can see.
 * `packages`: the packages its bun.lock lines name; without it, a bun.lock
 * change runs everything. `inert`: the RUNNER files whose change the runner
 * can't see; any other RUNNER change runs everything.
 */
export type Change = { paths: string[]; moved?: string[]; packages?: string[]; inert?: string[] };

/** Package names on the added and removed lines of a bun.lock diff. */
export function lockPackages(diff: string): string[] {
  const names = new Set<string>();
  for (const [, name] of diff.matchAll(/^[+-]\s+"((?:@[^"/]+\/)?[^"/@][^"]*)":/gm)) names.add(name);
  return [...names].sort();
}

/**
 * Whether a change to a RUNNER file is one `bun test` can't see, and the
 * dependency names it moves. bunfig.toml: only [lint] and [fmt] sections, or
 * comments, changed. package.json: only scripts other than `test`, comments,
 * the description, or dependency specs, whose names join the change's
 * packages. On main from 2026-10-18 to 12-02, 93 of 97 package.json commits
 * and 18 of 22 bunfig.toml commits were that kind; the rest changed the test
 * script, [test] or [install]. tsconfig.json is never inert: bun transpiles
 * with it.
 */
export function inertConfig(path: string, before: string, after: string): { inert: boolean; packages: string[] } {
  const no = { inert: false, packages: [] };
  if (path === "bunfig.toml") {
    // Setting lines per section. Comments and blank lines say nothing, and
    // [lint], [lint.*], [[lint.overrides]] and [fmt] are read by bun lint
    // and bun fmt, never by bun test.
    const read = (text: string) => {
      let section = "";
      const kept: string[] = [];
      for (const line of text.split("\n")) {
        const t = line.trim();
        const header = /^\[\[?([^\]]+)\]\]?$/.exec(t);
        if (header) section = header[1].trim();
        else if (t && !t.startsWith("#") && !/^(lint|fmt)(\.|$)/.test(section)) kept.push(`${section}\t${t}`);
      }
      return kept.join("\n");
    };
    return { inert: read(before) === read(after), packages: [] };
  }
  if (path === "package.json") {
    const DEPS = ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies", "catalog"];
    const a = JSON.parse(before),
      b = JSON.parse(after);
    const moved = new Set<string>();
    for (const key of DEPS)
      for (const name of new Set([...Object.keys(a[key] ?? {}), ...Object.keys(b[key] ?? {})])) if (a[key]?.[name] !== b[key]?.[name]) moved.add(name);
    // What the runner reads: everything else, and the test script.
    const read = (pkg: Record<string, unknown>) =>
      JSON.stringify(
        Object.entries(pkg)
          .filter(([key]) => !DEPS.includes(key) && !/^(\$comment|comment:.*|description|scripts)$/.test(key))
          .concat([["scripts.test", asRecord(pkg.scripts)?.test ?? null]]),
      );
    return read(a) === read(b) ? { inert: true, packages: [...moved].sort() } : no;
  }
  return no;
}

/** The test files a change can reach. A test file missing from the map runs. */
export function select(map: InputMap | null, tests: string[], { paths: changed, moved: entries = [], packages, inert = [] }: Change): Selection {
  const why: Record<string, string> = {};
  const all = (reason: string) => ({ run: tests, skip: [], why: Object.fromEntries(tests.map((t) => [t, reason])) });
  if (!map) return all("no input map");
  const global = changed.find((c) => GLOBAL.some((g) => g.test(c)) || (c === "bun.lock" && !packages) || (RUNNER.includes(c) && !inert.includes(c)));
  if (global) return all(`${global} changed`);
  const moved = new Set(packages ?? []);
  // A listing returns names, so only an added, removed or renamed entry changes
  // it; an edit in place reaches a test through the file it read. Until
  // 2026-11-22 any changed path matched, and since `bun test`'s discovery walk
  // lists every directory for every file (306 of 306 on 2026-11-22), any edit
  // anywhere selected the whole suite (gotcha 111).
  const touched = new Set(changed),
    dirs = new Set(entries.map(dirname));
  for (const test of tests) {
    const e = map.files[test];
    if (!e) why[test] = "not in the map";
    else if (e.always) why[test] = e.always;
    else if (e.tree && entries.length) why[test] = "lists tracked files, and the change adds or removes one";
    else {
      const used = e.uses.map((u) => map.files[u]);
      if (used.some((u) => !u || u.always)) why[test] = `uses ${e.uses.join(", ")}, which can't be mapped`;
      else {
        const reads = [e, ...used].flatMap((x) => x.reads),
          lists = [e, ...used].flatMap((x) => x.lists);
        const read = reads.find((r) => touched.has(r)),
          listed = lists.find((l) => dirs.has(l));
        const pkg = [e, ...used].flatMap((x) => x.packages ?? []).find((name) => moved.has(name));
        if (read) why[test] = `reads ${read}`;
        else if (listed) why[test] = `lists ${listed}`;
        else if (pkg) why[test] = `loads ${pkg}, which the lockfile moved`;
      }
    }
  }
  return { run: tests.filter((t) => why[t]), skip: tests.filter((t) => !why[t]), why };
}

/**
 * The map inside a downloaded `test-inputs` artifact at `dir`, or an error
 * naming what else it holds. Exactly one regular file, test-inputs.json, that
 * parses as a map: an artifact is written by whoever ran the workflow, and
 * anything else in it (a .env, a preload) would land in the checkout.
 */
export function mapArtifact(dir: string): InputMap {
  const found = readdirSync(dir).sort();
  const file = join(dir, "test-inputs.json");
  if (found.length !== 1 || found[0] !== "test-inputs.json" || !lstatSync(file).isFile())
    throw new Error(`the artifact holds ${found.join(", ") || "nothing"}, not test-inputs.json alone`);
  const map: InputMap = JSON.parse(readFileSync(file, "utf8"));
  if (!/^[0-9a-f]{40}$/.test(String(map.commit)) || !(map.files instanceof Object) || Array.isArray(map.files))
    throw new Error("the artifact's test-inputs.json is not an input map");
  return map;
}

/**
 * `selection` with 1 in `n` of its skipped files moved to run, so a read the
 * trace never saw (a branch it didn't take) still runs every few pushes. The
 * slice turns with `turn`, in practice HEAD's hash: a PR's CI runs on its
 * merge commit, which moves on every push. browser:check's --sample has the
 * same shape. Main runs every file, so a sampled file that fails on a PR is a
 * reach the map missed, or a flake, and never a failure main already had.
 */
export function sample(selection: Selection, n: number, turn: number): Selection {
  const k = turn % n;
  const picked = selection.skip.filter((_, i) => i % n === k);
  const why = { ...selection.why };
  for (const test of picked) why[test] = `sampled (slice ${k + 1} of ${n})`;
  return { run: [...selection.run, ...picked], skip: selection.skip.filter((_, i) => i % n !== k), why };
}

const gitAt = (root: string, ...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" });
const git = (...args: string[]) => gitAt(ROOT, ...args);

/**
 * The working tree at `root` as a git tree id, untracked files included and
 * ignored ones left out. It stages into a copy of the index, so the real index
 * stays as it was and the copy's stat cache spares rehashing unchanged files.
 */
export function snapshot(root: string): string {
  const dir = mkdtempSync(join(tmpdir(), "test-inputs-index-"));
  try {
    const index = join(dir, "index");
    const real = resolve(root, gitAt(root, "rev-parse", "--git-path", "index").trim());
    copyFileSync(real, index);
    // git trusts a cached stat only for entries older than the index file, so
    // the copy keeps the real index's mtime. With the copy's own, newer mtime,
    // a same-size edit in the same second as the last index write read as
    // unchanged: 8 of 300 runs missed it, measured 2026-12-07.
    const { atime, mtime } = statSync(real);
    utimesSync(index, atime, mtime);
    const env = { ...process.env, GIT_INDEX_FILE: index };
    execFileSync("git", ["add", "--all"], { cwd: root, env });
    return execFileSync("git", ["write-tree"], { cwd: root, env, encoding: "utf8" }).trim();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** What changed from `base` (a commit or tree) to `tree`, a snapshot. */
export function changeSince(root: string, base: string, tree: string): Change {
  const status = gitAt(root, "diff", "--name-status", base, tree).split("\n").filter(Boolean);
  const paths = status.flatMap((line) => line.split("\t").slice(1));
  const packages = new Set(lockPackages(gitAt(root, "diff", base, tree, "--", "bun.lock")));
  const inert: string[] = [];
  for (const line of status) {
    const [kind, path] = line.split("\t");
    // A RUNNER file added, removed or renamed is never inert.
    if (kind !== "M" || !RUNNER.includes(path)) continue;
    const config = inertConfig(path, gitAt(root, "show", `${base}:${path}`), gitAt(root, "show", `${tree}:${path}`));
    if (!config.inert) continue;
    inert.push(path);
    for (const name of config.packages) packages.add(name);
  }
  return {
    paths,
    moved: status.filter((line) => /^[ADRC]/.test(line)).flatMap((line) => line.split("\t").slice(1)),
    packages: [...packages].sort(),
    inert,
  };
}

/** The working tree and HEAD of this worktree's last green `run --since-last-run`. */
type LastGreen = { tree: string; head: string };
const lastGreenPath = () => resolve(ROOT, git("rev-parse", "--git-path", "test-inputs-last-green").trim());

/** The last green run, or null when there's none or git has pruned its tree. */
function lastGreen(): LastGreen | null {
  const path = lastGreenPath();
  if (!existsSync(path)) return null;
  const last: LastGreen = JSON.parse(readFileSync(path, "utf8"));
  try {
    git("cat-file", "-e", `${last.tree}^{tree}`);
    return last;
  } catch {
    return null;
  }
}
const testFiles = () => suiteFiles(ROOT);

function trackedSet(): Set<string> {
  const set = new Set<string>();
  for (const file of git("ls-files", "-z").split("\0").filter(Boolean)) {
    set.add(file);
    for (let d = dirname(file); d !== "."; d = dirname(d)) set.add(d);
  }
  return set;
}

function traced(command: string[], dir: string, name: string): Promise<{ code: number; log: string }> {
  const out = join(dir, name.replace(/\W/g, "_"));
  return new Promise((done) => {
    const child = spawn("strace", ["-f", "-qq", "-y", "-s", "4096", "-e", "trace=%file,%process,getdents64", "-o", out, ...command], {
      cwd: ROOT,
      stdio: "ignore",
    });
    child.on("close", (code) => done({ code: code ?? 1, log: existsSync(out) ? readFileSync(out, "utf8") : "" }));
  });
}

/**
 * package.json's `test` script, narrowed to `files`, or whole when `files` is
 * null. Bun reads a bare argument as a path filter, so each file is ./-anchored.
 */
export function suiteCommand(script: string, files: string[] | null): string[] {
  const { argv } = splitTestScript(script);
  return files ? [...argv, ...files.map((f) => `./${f}`)] : script.trim().split(/\s+/);
}

/**
 * Where every worktree of this repo finds the map. The worktree's own
 * test-inputs.json is gitignored, so a fresh worktree never had one and ran the
 * whole suite: on 2026-12-26, 0 of 36 worktrees with dependencies held a map.
 */
export const sharedMapPath = (root: string) => resolve(root, gitAt(root, "rev-parse", "--git-common-dir").trim(), "test-inputs.json");

/** The nightly trace runs once a day, so a map older than this has a successor. */
const MAP_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const GH_TIMEOUT_MS = 20_000;

/**
 * The shared map's path, fetched first when it's missing or a day old. A fetch
 * that fails (offline, no gh) says so and keeps the old map; with none at all
 * the caller runs the whole suite.
 */
export function sharedMap(path: string, fetch: (out: string) => void, now = Date.now()): string {
  if (existsSync(path) && now - statSync(path).mtimeMs < MAP_MAX_AGE_MS) return path;
  try {
    fetch(path);
  } catch (error) {
    const [said] = (error instanceof Error ? error.message : String(error)).split("\n");
    console.error(`test-inputs: couldn't fetch the input map (${said}); ${existsSync(path) ? "using the last one" : "`bun run test:map` retries"}`);
  }
  return path;
}

/**
 * Download the newest map main traced into `out`.
 * `gh run download -n test-inputs` alone takes the newest artifact of that
 * name from any run, a fork PR's included, and unpacks whatever it holds
 * into the checkout. So: main's own trace, by run id, into a temp dir,
 * and only one regular file that parses as a map moves into place.
 */
function fetchMap(out: string) {
  const gh = (...args: string[]) => execFileSync("gh", args, { cwd: ROOT, encoding: "utf8", timeout: GH_TIMEOUT_MS });
  const runs: { databaseId: number; event: string }[] = JSON.parse(
    gh("run", "list", "--workflow", "test-inputs.yml", "--branch", "main", "--status", "success", "--limit", "20", "--json", "databaseId,event"),
  );
  const run = runs.find((r) => r.event === "schedule" || r.event === "workflow_dispatch");
  if (!run) throw new Error("no successful scheduled or dispatched test-inputs run on main");
  const dir = mkdtempSync(join(tmpdir(), "test-inputs-map-"));
  try {
    gh("run", "download", String(run.databaseId), "-n", "test-inputs", "-D", dir);
    const map = mapArtifact(dir);
    // Two worktrees can fetch at once, so each writes its own partial file.
    const partial = `${out}.${process.pid}.partial`;
    copyFileSync(join(dir, "test-inputs.json"), partial);
    renameSync(partial, out);
    console.error(`test-inputs: map for ${map.commit.slice(0, 8)} from run ${run.databaseId}, in ${out}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * Fetch one commit from origin. --depth=1 only in a checkout that holds one
 * commit, as CI's does: anywhere else it writes .git/shallow, which cuts
 * history at that commit for every worktree sharing the clone. It asks about
 * HEAD because a clone can report itself shallow over an unrelated branch, as
 * this repo's did on 2026-12-26, and still hold all of main.
 */
export function fetchCommit(root: string, commit: string) {
  const onlyHead = gitAt(root, "rev-list", "--count", "--max-count=2", "HEAD").trim() === "1";
  gitAt(root, "fetch", "--quiet", ...(onlyHead ? ["--depth=1"] : []), "--no-tags", "origin", commit);
}

/** The map at `path` with its commit fetched; null with a reason when it can't be read. */
function loadMap(path: string | undefined): { map: InputMap } | { map: null; reason: string } {
  if (!path || !existsSync(path)) return { map: null, reason: "no input map" };
  const map: InputMap = JSON.parse(readFileSync(path, "utf8"));
  try {
    git("cat-file", "-e", `${map.commit}^{commit}`);
  } catch {
    // CI checks out one commit; the map's is on main, a fetch away.
    try {
      fetchCommit(ROOT, map.commit);
    } catch {
      return { map: null, reason: `the map's commit ${map.commit.slice(0, 8)} can't be fetched` };
    }
  }
  return { map };
}

async function pool<T>(items: T[], n: number, fn: (t: T) => Promise<void>) {
  let i = 0;
  const worker = async () => {
    while (i < items.length) await fn(items[i++]);
  };
  await Promise.all(Array.from({ length: n }, worker));
}

if (import.meta.main) {
  const [mode] = process.argv.slice(2);
  const arg = (flag: string) => (process.argv.includes(flag) ? process.argv[process.argv.indexOf(flag) + 1] : undefined);
  if (mode === "trace") {
    const out = arg("--out") ?? "test-inputs.json";
    const dir = mkdtempSync(join(tmpdir(), "test-inputs-"));
    const tracked = trackedSet();
    const files: Record<string, Entry> = {};
    const started = Date.now();
    // The producers first and alone: the build and the generator rewrite what
    // the tests then read.
    for (const [name, { command }] of Object.entries(PRODUCERS)) {
      const { code, log } = await traced(command, dir, name);
      files[name] =
        code === 0
          ? entry(accesses(log, ROOT), tracked, ROOT)
          : { reads: [], lists: [], uses: [], packages: [], always: `${command.join(" ")} exited ${code} under strace` };
      files[name].uses = files[name].uses.filter((u) => u !== name);
    }
    await pool(testFiles(), Number(arg("--jobs") ?? 4), async (test) => {
      const { code, log } = await traced(["bun", "test", "--preload", "./tools/lib/no-network.ts", "--timeout=60000", test], dir, test);
      files[test] =
        code === 0
          ? entry(accesses(log, ROOT, join(ROOT, test)), tracked, ROOT)
          : { reads: [], lists: [], uses: [], packages: [], always: `failed under strace (exit ${code})` };
    });
    rmSync(dir, { recursive: true, force: true });
    const map: InputMap = { commit: git("rev-parse", "HEAD").trim(), files };
    writeFileSync(out, JSON.stringify(map));
    const always = Object.entries(files).filter(([, e]) => e.always);
    console.log(`traced ${Object.keys(files).length} entries in ${Math.round((Date.now() - started) / 1000)} s; ${always.length} always run:`);
    for (const [name, e] of always) console.log(`  ${name}: ${e.always}`);
  } else if (mode === "fetch") {
    fetchMap(arg("--out") ?? sharedMapPath(ROOT));
  } else if (mode === "select" || mode === "run") {
    const sinceLastRun = process.argv.includes("--since-last-run");
    const loaded = loadMap(arg("--map") ?? (sinceLastRun ? sharedMap(sharedMapPath(ROOT), fetchMap) : undefined));
    const tests = testFiles();
    // Taken before the suite runs, so an edit made while it runs counts next time.
    const now: LastGreen = { tree: snapshot(ROOT), head: git("rev-parse", "HEAD").trim() };
    const last = sinceLastRun ? lastGreen() : null;
    let selection: Selection, reason: string;
    if (last && last.tree === now.tree && last.head === now.head) {
      // Even the always-run files: nothing they can see in this repo moved.
      selection = { run: [], skip: tests, why: {} };
      reason = "nothing changed since the last green run";
    } else if (!loaded.map) {
      selection = select(null, tests, { paths: [] });
      reason = loaded.reason;
    } else {
      // Against the map's commit, so main's later commits count as changes too.
      const change = changeSince(ROOT, last?.tree ?? loaded.map.commit, now.tree);
      selection = select(loaded.map, tests, change);
      reason = `${change.paths.length} changed path(s) since ${last ? "the last green run" : loaded.map.commit.slice(0, 8)}`;
      const n = Number(arg("--sample") ?? 0);
      if (!Number.isInteger(n) || n < 0) throw new Error(`--sample takes a whole number, got ${arg("--sample")}`);
      if (n > 0) {
        const reached = selection.run.length;
        selection = sample(selection, n, parseInt(now.head.slice(0, 8), 16));
        reason += `; ${reached} reached, ${selection.run.length - reached} sampled from the rest`;
      }
    }
    const { run, skip, why } = selection;
    console.error(`test-inputs: ${reason}; running ${run.length} of ${tests.length} test files`);
    const green = () => {
      if (sinceLastRun) writeFileSync(lastGreenPath(), JSON.stringify(now));
    };
    if (mode === "select") {
      if (process.argv.includes("--why")) for (const t of run) console.error(`  ${t}: ${why[t]}`);
      console.log(run.join("\n"));
    } else {
      for (const t of run) console.log(`  ${t}: ${why[t]}`);
      if (!run.length) {
        green();
        process.exit(0);
      }
      const { test: script } = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")).scripts;
      const [command, ...args] = suiteCommand(script, skip.length ? run : null);
      const status = spawnSync(command, args, { cwd: ROOT, stdio: "inherit" }).status ?? 1;
      if (status === 0) green();
      process.exit(status);
    }
  } else {
    console.error(
      "usage: bun tools/test-inputs.ts fetch [--out FILE] | trace --out FILE | select [--map FILE] [--why] [--since-last-run] [--sample N] | run [--map FILE] [--since-last-run] [--sample N]",
    );
    process.exit(2);
  }
}
