// ── test-inputs: a diff selects the test files that opened what it changed ──
import { assert, test } from "./contract-shared.ts";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import {
  PRODUCERS,
  accesses,
  changeSince,
  entry,
  fetchCommit,
  inertConfig,
  lockPackages,
  mapArtifact,
  packageOf,
  sample,
  select,
  sharedMap,
  sharedMapPath,
  snapshot,
  suiteCommand,
} from "../test-inputs.ts";
import type { InputMap } from "../test-inputs.ts";
import { getWorkerBundleDir } from "@cloudflare/build-output-utils";

// tools/test-inputs.ts reads `strace -f -y` logs. These lines are that format,
// trimmed: pid, syscall, args, and the result.

const ROOT = "/repo";
const LOG = [
  `101 openat(AT_FDCWD, "/repo/docs/GOTCHAS.md", O_RDONLY|O_CLOEXEC) = 3</repo/docs/GOTCHAS.md>`,
  `101 newfstatat(AT_FDCWD, "src/pages/new.html", 0x7ffd, 0) = -1 ENOENT (No such file or directory)`,
  `102 openat(7</repo/src/content>, "posts.json", O_RDONLY <unfinished ...>`,
  `101 getdents64(9</repo/src/pages>, 0x55d0 /* 12 entries */, 32768) = 384`,
  `102 <... openat resumed>) = 4</repo/src/content/posts.json>`,
  `101 openat(AT_FDCWD, "/repo/node_modules/wrangler/package.json", O_RDONLY) = 5`,
  `101 openat(AT_FDCWD, "/repo/.build/index.html", O_RDONLY) = 6`,
  `101 openat(AT_FDCWD, "/usr/lib/libc.so.6", O_RDONLY) = 3`,
].join("\n");
const TRACKED = new Set(["docs", "docs/GOTCHAS.md", "src", "src/content", "src/content/posts.json", "src/pages", "src/pages/a.html"]);

test("test-inputs: a trace keeps repo reads, resolves *at directories, and names what it can't map", () => {
  const found = accesses(LOG, ROOT);
  assert.ok(
    found.some((a) => a.path === "/repo/src/content/posts.json" && !a.missing),
    "openat on a directory fd joins the fd's path",
  );
  assert.ok(
    found.some((a) => a.path === "/repo/src/pages/new.html" && a.missing),
    "a relative stat resolves against the cwd",
  );
  assert.deepEqual(entry(found, TRACKED, ROOT), {
    reads: ["docs/GOTCHAS.md", "src/content/posts.json", "src/pages/new.html"],
    lists: ["src/pages"],
    uses: ["@build"],
    packages: ["wrangler"],
  });
  const untracked = entry(accesses(`104 openat(AT_FDCWD, "/repo/.cache/state.json", O_RDONLY) = 3`, ROOT), TRACKED, ROOT);
  assert.equal(untracked.always, "reads untracked .cache/state.json");
  assert.deepEqual(
    entry(accesses(`104 openat(AT_FDCWD, "/repo/counter/.wrangler/state/d1.sqlite", O_RDWR) = 3`, ROOT), TRACKED, ROOT).always,
    undefined,
    "wrangler state a test made for itself",
  );
});

const MAP: InputMap = {
  commit: "abc",
  files: {
    "tools/tests/docs.test.ts": { reads: ["docs/GOTCHAS.md", "tools/tests/docs.test.ts"], lists: [], uses: [], packages: [] },
    "tools/tests/pages.test.ts": { reads: ["tools/tests/pages.test.ts"], lists: ["src/pages"], uses: [], packages: ["wrangler"] },
    "tools/tests/built.test.ts": { reads: ["tools/tests/built.test.ts"], lists: [], uses: ["@build"], packages: [] },
    "tools/tests/git.test.ts": { reads: [], lists: [], uses: [], packages: [], always: "runs git log" },
    "tools/tests/ls.test.ts": { reads: [], lists: [], uses: [], packages: [], tree: true },
    "@build": { reads: ["src/worker/index.ts"], lists: [], uses: [], packages: ["oxc-minify"] },
  },
};
const TESTS = [
  "tools/tests/built.test.ts",
  "tools/tests/docs.test.ts",
  "tools/tests/git.test.ts",
  "tools/tests/ls.test.ts",
  "tools/tests/new.test.ts",
  "tools/tests/pages.test.ts",
];

test("test-inputs: a child keeps its parent's directory until it changes its own", () => {
  const log = [
    `200 clone3({flags=CLONE_VM|CLONE_VFORK, exit_signal=SIGCHLD}, 88 <unfinished ...>`,
    `201 chdir("/tmp/fixture") = 0`,
    `200 <... clone3 resumed>) = 201`,
    `201 openat(AT_FDCWD, "metadata.json", O_RDONLY) = 3</tmp/fixture/metadata.json>`,
    `200 openat(AT_FDCWD, "docs/GOTCHAS.md", O_RDONLY) = 4</repo/docs/GOTCHAS.md>`,
  ].join("\n");
  assert.deepEqual(
    accesses(log, ROOT).map((a) => a.path),
    ["/tmp/fixture/metadata.json", "/repo/docs/GOTCHAS.md"],
  );
  assert.deepEqual(entry(accesses(log, ROOT), TRACKED, ROOT).reads, ["docs/GOTCHAS.md"], "the fixture outside the repo isn't an input");
});

test("test-inputs: a vfork child's relative open resolves to the parent's chdir, even when it prints before the clone returns", () => {
  const log = [
    `300 chdir("/repo/docs") = 0`,
    `300 clone(child_stack=0xffffe51a6030, flags=CLONE_VM|CLONE_VFORK|SIGCHLD <unfinished ...>`,
    `301 openat(AT_FDCWD</repo/docs>, "GOTCHAS.md", O_RDONLY) = 3</repo/docs/GOTCHAS.md>`,
    `300 <... clone resumed>) = 301`,
    `301 openat(AT_FDCWD</repo/docs>, "missing.md", O_RDONLY) = -1 ENOENT (No such file or directory)`,
  ].join("\n");
  assert.deepEqual(accesses(log, ROOT), [
    { path: "/repo/docs/GOTCHAS.md", listed: false, missing: false, byGit: false },
    { path: "/repo/docs/missing.md", listed: false, missing: true, byGit: false },
  ]);
});

// strace can print a child's execve before its parent's clone returns, and
// execve prints no directory, so the map had placed a fixture repo's git in
// this one: contract-remote-photo-workflow read as always-run in 6 of 8
// traces under load (2026-12-04). The loader's first AT_FDCWD<dir> places it
// (gotcha 127).
test("test-inputs: a git child that execs before its parent's clone returns runs where the kernel says", () => {
  // The child's whole execve can print first, or only its start (traced: 2 of
  // the 8 runs had the whole call ahead of the clone's return).
  const raced = (argv: string[], split = false) => {
    const exec = `601 execve("/usr/bin/git", [${["git", ...argv].map((a) => JSON.stringify(a)).join(", ")}], 0x7ffd /* 30 vars */`;
    return [
      `600 chdir("/tmp/fixture") = 0`,
      `600 clone(child_stack=NULL, flags=SIGCHLD <unfinished ...>`,
      split ? `${exec} <unfinished ...>` : `${exec}) = 0`,
      `600 <... clone resumed>, child_tidptr=0x7f) = 601`,
      ...(split ? [`601 <... execve resumed>) = 0`] : []),
      `601 openat(AT_FDCWD</tmp/fixture>, "/etc/ld.so.cache", O_RDONLY|O_CLOEXEC) = 3</etc/ld.so.cache>`,
    ].join("\n");
  };
  const placed = (argv: string[]) => accesses(raced(argv), ROOT).find((a) => a.git !== undefined)?.path;
  assert.equal(placed(["add", "--", "public/images"]), "/tmp/fixture", "a fixture repo's git was placed in this one");
  assert.equal(placed(["-C", "sub", "status"]), "/tmp/fixture/sub", "-C resolves against the kernel's directory");
  assert.equal(accesses(raced(["status"], true), ROOT).find((a) => a.git !== undefined)?.path, "/tmp/fixture", "and when the execve is split");
  assert.equal(entry(accesses(raced(["add", "--", "public/images"]), ROOT), TRACKED, ROOT).always, undefined);
  const home = raced(["log"]).replaceAll("/tmp/fixture", "/repo");
  assert.equal(entry(accesses(home, ROOT), TRACKED, ROOT).always, "runs git log", "a git that runs here still always runs");
});

test("test-inputs: git is judged by the call and the repo it ran in", () => {
  const git = (cwd: string, ...argv: string[]) =>
    [
      `300 chdir("${cwd}") = 0`,
      `300 execve("/usr/bin/git", [${["git", ...argv].map((a) => JSON.stringify(a)).join(", ")}], 0x7ffd /* 30 vars */) = 0`,
      `300 openat(AT_FDCWD, "/repo/.git/index", O_RDONLY) = 3`,
    ].join("\n");
  assert.deepEqual(entry(accesses(git("/repo", "ls-files", "-z"), ROOT), TRACKED, ROOT), { reads: [], lists: [], uses: [], packages: [], tree: true });
  assert.equal(entry(accesses(git("/repo", "log", "--format=%H"), ROOT), TRACKED, ROOT).always, "runs git log --format=%H");
  assert.equal(
    entry(accesses(git("/tmp/scratch", "-c", "user.name=t", "commit", "-qm", "x"), ROOT), TRACKED, ROOT).always,
    undefined,
    "a temp repo of the test's own",
  );
  assert.equal(entry(accesses(git("/tmp/scratch", "-C", "/repo", "log"), ROOT), TRACKED, ROOT).always, "runs git log", "-C moves it back into this repo");
  assert.equal(entry(accesses(git("/repo", "init", "--quiet", "/tmp/scratch"), ROOT), TRACKED, ROOT).always, undefined, "init makes the repo it names");
  assert.equal(entry(accesses(git("/repo", "init", "--quiet"), ROOT), TRACKED, ROOT).always, "runs git init --quiet", "init with no directory is this repo");
  assert.equal(
    entry(accesses(`301 openat(AT_FDCWD, "/repo/.git/HEAD", O_RDONLY) = 3`, ROOT), TRACKED, ROOT).always,
    "reads .git",
    "a test reading .git itself",
  );
});

// symlink(target, link) opens nothing at target: it's the text the link holds.
// Read as a path from the repo root, a fixture's symlink("real", ...) marked
// two tests always-run in every map (traced 2026-12-15).
test("test-inputs: a symlink counts as the link it makes, not the target it names", () => {
  const paths = (line: string) => accesses(line, ROOT).map((a) => a.path);
  assert.deepEqual(paths(`400 symlink("real", "/tmp/fixture/link") = 0`), ["/tmp/fixture/link"]);
  assert.deepEqual(paths(`400 symlinkat("real", AT_FDCWD</repo>, "/tmp/fixture/link") = 0`), ["/tmp/fixture/link"]);
  assert.deepEqual(paths(`400 symlinkat("real", 7</tmp/fixture>, "link") = 0`), ["/tmp/fixture/link"], "a relative link joins its directory fd");
  assert.equal(entry(accesses(`400 symlink("real", "link") = 0`, ROOT), TRACKED, ROOT).always, "reads untracked link", "a link made in this repo still counts");
});

// A producer that reads back an output PRODUCERS doesn't name can't be mapped,
// and then every test that uses it runs on every change. The Build Output tree
// did that to @build's 15 users until 2026-12-15.
test("test-inputs: the Build Output tree belongs to @build, and the counter's to its own test", () => {
  const bundle = relative("/repo", getWorkerBundleDir("/repo"));
  const read = (path: string) => entry(accesses(`401 openat(AT_FDCWD, "/repo/${path}/index.js", O_RDONLY) = 3`, ROOT), TRACKED, ROOT);
  assert.ok(
    PRODUCERS["@build"].dirs.some((d) => bundle.startsWith(`${d}/`)),
    `${bundle} is under no @build dir`,
  );
  assert.deepEqual(read(bundle), { reads: [], lists: [], uses: ["@build"], packages: [] });
  assert.deepEqual(read(`counter/${bundle}`), { reads: [], lists: [], uses: [], packages: [] });
  assert.equal(read(`lens-reader/${bundle}`).always, `reads untracked lens-reader/${bundle}/index.js`, "another Worker's tree still can't be mapped");
});

test("test-inputs: a file a test reads but never imports selects it, and nothing else that doesn't read it", () => {
  const { run, why } = select(MAP, TESTS, { paths: ["docs/GOTCHAS.md"] });
  assert.deepEqual(run, ["tools/tests/docs.test.ts", "tools/tests/git.test.ts", "tools/tests/new.test.ts"]);
  assert.equal(why["tools/tests/docs.test.ts"], "reads docs/GOTCHAS.md");
  assert.equal(why["tools/tests/new.test.ts"], "not in the map");
});

test("test-inputs: a new file in a listed directory, and a source the build read, each select their readers", () => {
  assert.equal(select(MAP, TESTS, { paths: ["src/pages/b.html"], moved: ["src/pages/b.html"] }).why["tools/tests/pages.test.ts"], "lists src/pages");
  assert.ok(
    !select(MAP, TESTS, { paths: ["src/pages/deep/b.html"], moved: ["src/pages/deep/b.html"] }).run.includes("tools/tests/pages.test.ts"),
    "only the directory it listed",
  );
  assert.equal(select(MAP, TESTS, { paths: ["src/worker/index.ts"] }).why["tools/tests/built.test.ts"], "reads src/worker/index.ts");
});

// A listing returns names, so an edit in place leaves it as it was; the file's
// readers are what rerun. Every test lists every directory through bun test's
// own discovery walk, so this is the difference between 1 file and the suite
// (gotcha 111).
test("test-inputs: an edit in place in a listed directory selects its readers, not its listers", () => {
  assert.ok(!select(MAP, TESTS, { paths: ["src/pages/a.html"] }).run.includes("tools/tests/pages.test.ts"));
  assert.equal(select(MAP, TESTS, { paths: ["src/pages/a.html"], moved: ["src/pages/a.html"] }).why["tools/tests/pages.test.ts"], "lists src/pages");
});

// bun test's main thread walks the repo for test files, then opens the one it
// was given. Every listing before that open is the walk, the same for every
// test, so a dictionary roll that adds a file to src/dict selected the whole
// suite (gotcha 124). The test's own listings come after the open.
test("test-inputs: the runner's discovery walk is no input, and the test's own listing still is", () => {
  const log = [
    `500 getdents64(9</repo/src/dict>, 0x55d0 /* 40 entries */, 32768) = 2048`,
    `501 getdents64(10</repo/docs>, 0x55d0 /* 3 entries */, 32768) = 96`,
    `500 openat(AT_FDCWD, "/repo/tools/tests/x.test.ts", O_RDONLY) = -1 ENOENT (No such file or directory)`,
    `500 getdents64(9</repo/src/content>, 0x55d0 /* 4 entries */, 32768) = 128`,
    `500 openat(AT_FDCWD, "/repo/tools/tests/x.test.ts", O_RDONLY|O_CLOEXEC) = 11</repo/tools/tests/x.test.ts>`,
    `500 getdents64(12</repo/src/pages>, 0x55d0 /* 12 entries */, 32768) = 384`,
  ].join("\n");
  const found = accesses(log, ROOT, "/repo/tools/tests/x.test.ts");
  const x = "tools/tests/x.test.ts",
    map: InputMap = { commit: "abc", files: { [x]: entry(found, new Set([...TRACKED, x]), ROOT) } };
  const added = (path: string) => select(map, [x], { paths: [path], moved: [path] }).why[x];
  assert.equal(added("src/pages/b.html"), "lists src/pages", "a test that lists a directory was skipped when an entry was added there");
  assert.deepEqual(
    found.filter((a) => a.startup && a.listed).map((a) => a.path),
    ["/repo/src/dict", "/repo/src/content"],
    "the first process's listings before it opens the test, past a failed open; another process's never",
  );
  assert.deepEqual(entry(found, TRACKED, ROOT).lists, ["docs", "src/pages"], "the runner's discovery walk leaked into a test's inputs");
  assert.deepEqual(entry(accesses(log, ROOT), TRACKED, ROOT).lists, ["docs", "src/content", "src/dict", "src/pages"], "with no anchor nothing is startup");
});

// bun test reads bunfig.toml, package.json and tsconfig.json before it opens
// the test file, so every test read all three and a [lint] rule or a new
// script ran the whole suite. select() now judges a change to one by the part
// the runner reads; a test that reads one itself, or a bun it spawns, still
// selects on it (gotcha 126).
test("test-inputs: the runner's config read is no input, and a test's own read still is", () => {
  const tracked = new Set(["bunfig.toml", "package.json", "tools", "tools/tests", "tools/tests/x.test.ts"]);
  const startup = [
    `500 openat(AT_FDCWD, "/repo/bunfig.toml", O_RDONLY) = 3</repo/bunfig.toml>`,
    `500 openat(AT_FDCWD, "/repo/package.json", O_RDONLY) = 3</repo/package.json>`,
    `500 openat(AT_FDCWD, "/repo/tools/tests/x.test.ts", O_RDONLY|O_CLOEXEC) = 11</repo/tools/tests/x.test.ts>`,
  ];
  const own = [
    `500 openat(AT_FDCWD, "/repo/package.json", O_RDONLY) = 12</repo/package.json>`,
    `501 openat(AT_FDCWD, "/repo/bunfig.toml", O_RDONLY) = 3</repo/bunfig.toml>`,
  ];
  const anchor = "/repo/tools/tests/x.test.ts";
  assert.deepEqual(
    entry(accesses(startup.join("\n"), ROOT, anchor), tracked, ROOT).reads,
    ["tools/tests/x.test.ts"],
    "the runner's config read leaked into a test's inputs",
  );
  assert.deepEqual(
    entry(accesses([...startup, ...own].join("\n"), ROOT, anchor), tracked, ROOT).reads,
    ["bunfig.toml", "package.json", "tools/tests/x.test.ts"],
    "the test's own read after the open, and a child's, stay",
  );
});

test("test-inputs: a config change the runner can't see is inert, and one it reads is not", () => {
  const bunfig = `[install]\nlinker = "isolated"\n\n[test]\nroot = "."\n\n[lint]\nignorePatterns = []\n\n[[lint.overrides]]\nfiles = ["a"]\n\n[fmt]\nprintWidth = 140\n`;
  const edit = (from: string, to: string) => inertConfig("bunfig.toml", bunfig, bunfig.replace(from, to)).inert;
  assert.equal(edit("ignorePatterns = []", 'ignorePatterns = [".build/**"]'), true, "[lint]");
  assert.equal(edit(`files = ["a"]`, `files = ["b"]`), true, "[[lint.overrides]]");
  assert.equal(edit("printWidth = 140", "printWidth = 80"), true, "[fmt]");
  assert.equal(edit("[test]\n", "[test]\n# why the root is .\n"), true, "a comment");
  assert.equal(edit(`root = "."`, `root = "tools"`), false, "[test]");
  assert.equal(edit(`linker = "isolated"`, `linker = "hoisted"`), false, "[install]");

  const pkg = JSON.stringify({
    name: "site",
    type: "module",
    scripts: { test: "bun test ./tools/tests/", build: "bun tools/build.ts" },
    devDependencies: { wrangler: "4.0.0" },
    catalog: { "oxc-minify": "0.155.0" },
  });
  const change = (
    fn: (p: { scripts: Record<string, string>; devDependencies: Record<string, string>; catalog: Record<string, string>; [key: string]: unknown }) => void,
  ) => {
    const p = JSON.parse(pkg);
    fn(p);
    return inertConfig("package.json", pkg, JSON.stringify(p));
  };
  assert.deepEqual(
    change((p) => (p.scripts.build = "bun tools/build.ts --fast")),
    { inert: true, packages: [] },
    "another script",
  );
  assert.deepEqual(
    change((p) => (p.description = "a site")),
    { inert: true, packages: [] },
    "the description",
  );
  assert.deepEqual(
    change((p) => ((p.devDependencies.wrangler = "4.1.0"), (p.catalog["oxc-minify"] = "0.156.0"))),
    { inert: true, packages: ["oxc-minify", "wrangler"] },
    "a dependency spec, by name",
  );
  assert.equal(change((p) => (p.scripts.test = "bun test --isolate ./tools/tests/")).inert, false, "the test script");
  assert.equal(change((p) => (p.type = "commonjs")).inert, false, "module type");
  assert.equal(change((p) => (p.workspaces = ["cal"])).inert, false, "a new top-level key");
  assert.equal(inertConfig("tsconfig.json", "{}", `{"compilerOptions":{}}`).inert, false, "tsconfig.json never is");
});

test("test-inputs: an inert config change runs its own readers, and one the runner reads runs everything", () => {
  const map: InputMap = {
    ...MAP,
    files: { ...MAP.files, "tools/tests/docs.test.ts": { ...MAP.files["tools/tests/docs.test.ts"], reads: ["docs/GOTCHAS.md", "package.json"] } },
  };
  const inert = select(map, TESTS, { paths: ["package.json"], inert: ["package.json"], packages: ["wrangler"] });
  assert.deepEqual(inert.run, ["tools/tests/docs.test.ts", "tools/tests/git.test.ts", "tools/tests/new.test.ts", "tools/tests/pages.test.ts"]);
  assert.equal(inert.why["tools/tests/docs.test.ts"], "reads package.json");
  assert.equal(inert.why["tools/tests/pages.test.ts"], "loads wrangler, which the lockfile moved");
  for (const path of ["package.json", "bunfig.toml", "tsconfig.json"])
    assert.deepEqual(select(map, TESTS, { paths: [path] }).skip, [], `a runner config change the runner reads must run everything (${path})`);
});

test("test-inputs: a test that lists tracked files reruns when the change adds or removes one", () => {
  assert.ok(select(MAP, TESTS, { paths: ["src/new.ts"], moved: ["src/new.ts"] }).run.includes("tools/tests/ls.test.ts"));
  assert.ok(!select(MAP, TESTS, { paths: ["src/old.ts"] }).run.includes("tools/tests/ls.test.ts"), "an edit in place doesn't");
});

test("test-inputs: a global input, or no map, runs everything", () => {
  assert.deepEqual(select(MAP, TESTS, { paths: [".github/workflows/ci.yml"] }).skip, []);
  assert.notDeepEqual(select(MAP, TESTS, { paths: [".github/workflows/photos.yml"] }).skip, [], "another workflow is an ordinary input");
  assert.deepEqual(select(null, TESTS, { paths: [] }).skip, []);
  assert.deepEqual(select(MAP, TESTS, { paths: ["README.md"] }).skip, [
    "tools/tests/built.test.ts",
    "tools/tests/docs.test.ts",
    "tools/tests/ls.test.ts",
    "tools/tests/pages.test.ts",
  ]);
});

test("test-inputs: a lockfile change reruns the tests that loaded a package it moved, or everything when it can't say", () => {
  assert.equal(packageOf("node_modules/.bun/wrangler@3.1.0/node_modules/wrangler/wrangler-dist/cli.js"), "wrangler");
  assert.equal(packageOf("node_modules/@cloudflare/config/dist/index.js"), "@cloudflare/config");
  assert.equal(packageOf("node_modules/.bin/wrangler"), null);
  const diff = [
    `@@ -10,7 +10,7 @@`,
    `-    "oxc-minify": "0.155.0",`,
    `+    "oxc-minify": "0.156.0",`,
    `     "wrangler": "https://pkg.pr.new/wrangler@009ca6e",`,
    `-    "oxc-minify": ["oxc-minify@0.155.0", "", {}, "sha512-a"],`,
    `+    "oxc-minify": ["oxc-minify@0.156.0", "", {}, "sha512-b"],`,
  ].join("\n");
  assert.deepEqual(lockPackages(diff), ["oxc-minify"], "an unchanged context line names nothing");
  const { run, why } = select(MAP, TESTS, { paths: ["bun.lock"], packages: lockPackages(diff) });
  assert.deepEqual(run, ["tools/tests/built.test.ts", "tools/tests/git.test.ts", "tools/tests/new.test.ts"]);
  assert.equal(why["tools/tests/built.test.ts"], "loads oxc-minify, which the lockfile moved");
  assert.deepEqual(select(MAP, TESTS, { paths: ["bun.lock"] }).skip, [], "without the packages, bun.lock is global");
});

test("test-inputs: run is package.json's test script, narrowed to ./-anchored files or left whole", () => {
  const { test: script } = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")).scripts;
  assert.deepEqual(suiteCommand(script, null), script.split(" "), "unnarrowed, it is bun run test");
  const narrowed = suiteCommand(script, ["tools/tests/a.test.ts"]);
  assert.deepEqual(narrowed.slice(0, -1), script.split(" ").slice(0, -2), "the same flags, without the two roots");
  assert.equal(narrowed.at(-1), "./tools/tests/a.test.ts", "a bare path would be a substring filter");
  assert.throws(() => suiteCommand("bun test --parallel=4 tools/", ["tools/tests/a.test.ts"]), /doesn't end in \.\/-anchored roots/);
});

test("test-inputs: a snapshot diff names edits, deletions and untracked files, skips ignored ones, and leaves the index alone", () => {
  const root = mkdtempSync(join(tmpdir(), "test-inputs-snapshot-"));
  // A repo of the test's own, so the user's signing and hooks stay out of it.
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args], {
      cwd: root,
      encoding: "utf8",
    });
  try {
    git("init", "--quiet");
    writeFileSync(join(root, ".gitignore"), "out/\n");
    writeFileSync(join(root, "a.txt"), "a\n");
    writeFileSync(join(root, "b.txt"), "b\n");
    git("add", "--all");
    git("commit", "--quiet", "-m", "base");
    const base = snapshot(root);
    assert.equal(base, git("rev-parse", "HEAD^{tree}").trim(), "a clean tree snapshots to HEAD's tree");

    writeFileSync(join(root, "a.txt"), "a, edited\n");
    unlinkSync(join(root, "b.txt"));
    writeFileSync(join(root, "c.txt"), "c\n");
    mkdirSync(join(root, "out"));
    writeFileSync(join(root, "out", "built.txt"), "ignored\n");
    const edited = snapshot(root);
    assert.deepEqual(changeSince(root, base, edited), { paths: ["a.txt", "b.txt", "c.txt"], moved: ["b.txt", "c.txt"], packages: [], inert: [] });
    assert.deepEqual(changeSince(root, "HEAD", edited).paths, ["a.txt", "b.txt", "c.txt"], "a commit works as the base too");
    assert.equal(snapshot(root), edited, "the same tree snapshots to the same id");
    assert.deepEqual(changeSince(root, edited, snapshot(root)).paths, [], "and diffs to nothing");
    assert.equal(git("status", "--porcelain"), " M a.txt\n D b.txt\n?? c.txt\n", "the real index stages nothing");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("test-inputs: a snapshot diff says which runner config files changed only where the runner can't see", () => {
  const root = mkdtempSync(join(tmpdir(), "test-inputs-config-"));
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args], {
      cwd: root,
      encoding: "utf8",
    });
  try {
    git("init", "--quiet");
    writeFileSync(join(root, "package.json"), `{"scripts":{"test":"bun test","build":"bun b.ts"},"devDependencies":{"wrangler":"4.0.0"}}`);
    writeFileSync(join(root, "bunfig.toml"), `[test]\nroot = "."\n`);
    git("add", "--all");
    git("commit", "--quiet", "-m", "base");
    const base = snapshot(root);
    writeFileSync(join(root, "package.json"), `{"scripts":{"test":"bun test","build":"bun c.ts"},"devDependencies":{"wrangler":"4.1.0"}}`);
    writeFileSync(join(root, "bunfig.toml"), `[test]\nroot = "tools"\n`);
    writeFileSync(join(root, "tsconfig.json"), "{}");
    const change = changeSince(root, base, snapshot(root));
    assert.deepEqual(change.inert, ["package.json"], "bunfig's [test] is read, and a new tsconfig.json never is inert");
    assert.deepEqual(change.packages, ["wrangler"], "a dependency spec names its package");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("test-inputs: a snapshot sees a same-size edit made in the same second as the last index write", () => {
  const root = mkdtempSync(join(tmpdir(), "test-inputs-racy-"));
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args], {
      cwd: root,
      encoding: "utf8",
    });
  try {
    git("init", "--quiet");
    // snapshot's own git calls read this; with ctime trusted, the rewrite's new
    // ctime would give the edit away and the test would pass on any snapshot.
    git("config", "core.trustctime", "false");
    // One fixed second for the file and the index, as when an edit lands in
    // the second of the last commit, without waiting on the clock.
    const second = new Date(Math.floor(Date.now() / 1000) * 1000 - 60_000);
    const file = join(root, "a.txt");
    writeFileSync(file, "b.ts\n");
    utimesSync(file, second, second);
    git("add", "--all");
    git("commit", "--quiet", "-m", "base");
    utimesSync(join(root, ".git", "index"), second, second);
    const base = snapshot(root);
    assert.deepEqual(changeSince(root, base, snapshot(root)).paths, [], "untouched, it diffs to nothing");
    writeFileSync(file, "c.ts\n");
    utimesSync(file, second, second);
    assert.deepEqual(changeSince(root, base, snapshot(root)).paths, ["a.txt"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// newfstatat on a connected socket, which strace -y names `socket:[inode]`.
// Every map until 2026-12-26 read it as an untracked file in this repo, so each
// test that talked to a workerd over a socket ran on every change.
test("test-inputs: an fd on a socket or pipe is no file, and a real fd still is", () => {
  // The trace runs with the repo as its cwd, which is what put the bare name
  // inside the repo, so this one can't use the made-up ROOT.
  const root = process.cwd();
  const at = (fd: string) => entry(accesses(`500 newfstatat(${fd}, "", {st_mode=S_IFREG|0644}, AT_EMPTY_PATH) = 0`, root), TRACKED, root);
  for (const fd of ["10<socket:[23476]>", "11<pipe:[991]>", "12<anon_inode:[eventpoll]>"]) {
    assert.deepEqual(at(fd), { reads: [], lists: [], uses: [], packages: [] }, fd);
  }
  assert.deepEqual(at(`7<${root}/docs/GOTCHAS.md>`).reads, ["docs/GOTCHAS.md"], "fstat on an open file reads that file");
  assert.equal(at(`8<${root}/.cache/state.json>`).always, "reads untracked .cache/state.json", "an untracked file still can't be mapped");
});

test("test-inputs: --sample runs 1 in n of the skipped files, and n turns cover each exactly once", () => {
  const skip = ["s0", "s1", "s2", "s3", "s4", "s5", "s6"];
  const selection = { run: ["r0"], skip, why: { r0: "reads docs/GOTCHAS.md" } };
  assert.deepEqual(sample(selection, 3, 7), {
    run: ["r0", "s1", "s4"],
    skip: ["s0", "s2", "s3", "s5", "s6"],
    why: { r0: "reads docs/GOTCHAS.md", s1: "sampled (slice 2 of 3)", s4: "sampled (slice 2 of 3)" },
  });
  const turns = [0, 1, 2].map((turn) => sample(selection, 3, turn).run.slice(1));
  assert.deepEqual(turns.flat().sort(), skip, "3 turns of n=3 run every skipped file once");
  assert.deepEqual(sample(selection, 1, 12345).skip, [], "n=1 runs everything");
  assert.deepEqual(sample({ run: ["r0"], skip: [], why: {} }, 5, 2).run, ["r0"], "nothing skipped, nothing to sample");
});

test("test-inputs: a fetched artifact moves in only when it is the map alone", () => {
  const map = JSON.stringify({ commit: "381b6ff9e4292d1bf7ecf2b6430a5d91dd4babbe", files: {} });
  const artifact = (files: Record<string, string>) => {
    const dir = mkdtempSync(join(tmpdir(), "test-inputs-artifact-"));
    for (const [name, body] of Object.entries(files)) writeFileSync(join(dir, name), body);
    return dir;
  };
  const ok = artifact({ "test-inputs.json": map });
  const extra = artifact({ "test-inputs.json": map, ".env": "BUN_OPTIONS=--preload ./evil.ts\n" });
  const notMap = artifact({ "test-inputs.json": JSON.stringify({ commit: "main", files: {} }) });
  const linked = artifact({ "target.json": map });
  symlinkSync(join(linked, "target.json"), join(linked, "test-inputs.json"));
  rmSync(join(linked, "target.json"));
  try {
    assert.equal(mapArtifact(ok).commit, "381b6ff9e4292d1bf7ecf2b6430a5d91dd4babbe");
    assert.throws(() => mapArtifact(extra), /holds \.env, test-inputs\.json, not test-inputs\.json alone/);
    assert.throws(() => mapArtifact(notMap), /is not an input map/);
    assert.throws(() => mapArtifact(linked), /not test-inputs\.json alone/);
  } finally {
    for (const dir of [ok, extra, notMap, linked]) rmSync(dir, { recursive: true, force: true });
  }
});

test("test-inputs: every worktree reads one shared map, fetched when it's missing or a day old", () => {
  const top = mkdtempSync(join(tmpdir(), "test-inputs-shared-"));
  const repo = join(top, "repo"),
    linked = join(top, "linked");
  const git = (...args: string[]) => execFileSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@t", ...args], { stdio: "ignore" });
  const DAY = 24 * 60 * 60 * 1000;
  try {
    mkdirSync(repo);
    git("init", "--quiet");
    git("commit", "--quiet", "--allow-empty", "--no-gpg-sign", "-m", "x");
    git("worktree", "add", "--quiet", "--detach", linked);
    const path = sharedMapPath(repo);
    assert.equal(realpathSync(dirname(sharedMapPath(linked))), realpathSync(dirname(path)), "a linked worktree resolves to the main checkout's git dir");

    const fetched: string[] = [];
    const fetch = (out: string) => {
      fetched.push(out);
      writeFileSync(out, "{}");
    };
    const offline = () => {
      throw new Error("offline");
    };
    assert.equal(sharedMap(path, offline), path);
    assert.equal(existsSync(path), false, "a failed first fetch leaves no map, so the caller runs the whole suite");
    sharedMap(path, fetch);
    assert.deepEqual(fetched, [path], "a missing map is fetched");
    const made = statSync(path).mtimeMs;
    sharedMap(path, fetch, made + DAY - 1);
    assert.equal(fetched.length, 1, "a map under a day old is reused");
    sharedMap(path, offline, made + DAY);
    assert.equal(readFileSync(path, "utf8"), "{}", "a failed refresh keeps the old map");
    sharedMap(path, fetch, made + DAY);
    assert.equal(fetched.length, 2, "a day-old map is fetched again");
  } finally {
    rmSync(top, { recursive: true, force: true });
  }
});

test("test-inputs: fetching the map's commit cuts history only in a checkout that holds one commit", () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "test-inputs-fetch-")));
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8", stdio: "pipe" }).trim();
  const [up, full, cut, ci] = ["up", "full", "cut", "ci"].map((name) => join(dir, name));
  try {
    mkdirSync(up);
    git(up, "init", "-q", "-b", "main");
    git(up, "config", "uploadpack.allowAnySHA1InWant", "true");
    for (const m of ["one", "two"]) git(up, "commit", "-q", "--allow-empty", "-m", m);
    for (const clone of [full, cut]) git(dir, "clone", "-q", `file://${up}`, clone);
    git(dir, "clone", "-q", "--depth=1", `file://${up}`, ci);
    // A side branch fetched at depth 1 marks the whole clone shallow.
    git(up, "checkout", "-q", "-b", "side");
    git(up, "commit", "-q", "--allow-empty", "-m", "side");
    git(cut, "fetch", "-q", "--depth=1", "origin", git(up, "rev-parse", "HEAD"));
    assert.equal(git(cut, "rev-parse", "--is-shallow-repository"), "true");
    git(up, "checkout", "-q", "main");
    git(up, "commit", "-q", "--allow-empty", "-m", "three");
    const commit = git(up, "rev-parse", "HEAD");
    for (const clone of [full, cut, ci]) fetchCommit(clone, commit);
    assert.equal(git(full, "rev-list", "--count", commit), "3");
    assert.equal(git(full, "rev-parse", "--is-shallow-repository"), "false");
    assert.equal(git(cut, "rev-list", "--count", commit), "3", "main keeps its history in a clone cut somewhere else");
    assert.equal(git(ci, "rev-list", "--count", commit), "1");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
