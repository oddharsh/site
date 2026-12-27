// ── push gate: which commands it holds, and what it says when it does ───────
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assert, test } from "./contract-shared.ts";
import { GATES, gateRoot, passedBefore, pushDir, remember, treeId, verdict } from "../push-gate.ts";

// tools/push-gate.ts runs before every Bash call an agent makes, so it has to
// pick out the pushes from this repo and leave everything else alone,
// including pushes to the upstream repos sessions also work in.

const root = "/work/site";

test("push gate: catches a push or PR, however the command is chained", () => {
  for (const command of [
    "git push",
    "rtk git push -u origin claude/x",
    "git add -A && git commit -m msg && rtk git push",
    "cd tools && git push",
    "GIT_TRACE=0 git push --force-with-lease",
    "gh pr create --title t --body b",
    `git -C ${root} push`,
  ])
    assert.equal(pushDir(command, root) !== null, true, command);
  assert.equal(pushDir("cd /elsewhere && git push", root), "/elsewhere", "it follows cd to where the push runs");
  assert.equal(pushDir(`git -C ../other push`, root), "/work/other");
});

test("push gate: leaves alone what isn't a push", () => {
  for (const command of [
    "git status",
    "git log --oneline origin/main..",
    "echo git push",
    "gh pr view 1492",
    "git push origin --delete claude/old",
    "SKIP_PUSH_GATE=1 git push",
  ])
    assert.equal(pushDir(command, root), null, command);
});

test("push gate: says which gates failed, and nothing when all pass", () => {
  const pass = (gate) => ({ gate, code: 0, out: "ok" });
  assert.equal(verdict(GATES.map(pass)), null);
  const msg = verdict([pass("lint"), { gate: "typecheck", code: 1, out: "src/x.ts(1,1): error TS2322" }]);
  assert.match(msg ?? "", /typecheck failed/);
  assert.match(msg ?? "", /TS2322/);
  assert.doesNotMatch(msg ?? "", /== bun run lint/);
});

test("push gate: is registered on Bash, and every gate is a package.json script", () => {
  const settings = JSON.parse(readFileSync(new URL("../../.claude/settings.json", import.meta.url), "utf8"));
  const pre = settings.hooks.PreToolUse.find((h) => h.matcher === "Bash");
  assert.match(pre?.hooks?.[0]?.command ?? "", /hook-when\.sh" push-gate\.ts /);
  const { scripts } = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8"));
  for (const gate of GATES) assert.ok(scripts[gate], `${gate} is not a script`);
});

test("push gate: a tree's id moves with every file the gates read, and leaves the index alone", () => {
  const dir = mkdtempSync(join(tmpdir(), "push-gate-tree-"));
  try {
    const git = (...args: string[]) =>
      execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], { cwd: dir, encoding: "utf8" });
    git("init", "-q");
    // An edit inside one timestamp tick (ext4 ticks about every 4 ms) leaves
    // size, mtime and ctime as the index cached them, so only git's racy-entry
    // check (file mtime >= index mtime) makes add rehash it. Pin both mtimes
    // to one second, and ignore ctime, so that case runs on every machine.
    git("config", "core.trustctime", "false");
    const tick = 1_700_000_000;
    writeFileSync(join(dir, ".gitignore"), "out/\n");
    writeFileSync(join(dir, "a.ts"), "export const a = 1;\n");
    utimesSync(join(dir, "a.ts"), tick, tick);
    git("add", "-A");
    git("commit", "-qm", "base");
    const base = treeId(dir);
    assert.equal(base, git("rev-parse", "HEAD^{tree}").trim(), "a clean tree is the commit's tree");
    mkdirSync(join(dir, "out"));
    writeFileSync(join(dir, "out/build.js"), "ignored");
    assert.equal(treeId(dir), base, "an ignored file isn't something the gates read");
    writeFileSync(join(dir, "b.ts"), "export const b = 2;\n");
    const untracked = treeId(dir);
    assert.notEqual(untracked, base, "an untracked file is");
    writeFileSync(join(dir, "a.ts"), "export const a = 2;\n");
    utimesSync(join(dir, "a.ts"), tick, tick);
    utimesSync(join(dir, ".git/index"), tick, tick);
    assert.notEqual(treeId(dir), untracked, "so is an unstaged edit, even one the index stat data cannot see");
    assert.equal(git("diff", "--cached", "--name-only"), "", "the real index never moved");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("push gate: remembers a passing tree, and only that one", () => {
  const dir = mkdtempSync(join(tmpdir(), "push-gate-memo-"));
  try {
    const memo = join(dir, "push-gate-passed");
    assert.equal(passedBefore(memo, "t1 bun-1.4.4"), false);
    remember(memo, "t1 bun-1.4.4");
    assert.equal(passedBefore(memo, "t1 bun-1.4.4"), true);
    assert.equal(passedBefore(memo, "t1 bun-1.4.5"), false, "another bun runs the gates again");
    for (let i = 0; i < 60; i++) remember(memo, `t${i + 2} bun-1.4.4`);
    assert.equal(passedBefore(memo, "t1 bun-1.4.4"), false, "the memo keeps the last 50");
    assert.equal(passedBefore(memo, "t61 bun-1.4.4"), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// A push from another worktree of this repo is held to that worktree's tree.
// Until 2026-11-30 the hook gated CLAUDE_PROJECT_DIR: a sibling worktree's push
// skipped the gate, and a nested one ran the gates on the parent's tree.
test("push gate: holds a push to the tree of the worktree it runs from", () => {
  const dir = mkdtempSync(join(tmpdir(), "push-gate-worktrees-"));
  try {
    const git = (cwd: string, ...args: string[]) =>
      execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8" });
    const scripts = (code: number) => JSON.stringify({ scripts: Object.fromEntries(GATES.map((g) => [g, `exit ${code}`])) });
    const main = join(dir, "main");
    mkdirSync(main);
    git(main, "init", "-q");
    writeFileSync(join(main, "package.json"), scripts(0));
    git(main, "add", "-A");
    git(main, "commit", "-qm", "base");
    const sibling = join(dir, "sibling");
    const nested = join(main, "nested");
    git(main, "worktree", "add", "-q", "-b", "s", sibling);
    git(main, "worktree", "add", "-q", "-b", "n", nested);
    // Each worktree's own package.json decides its gates, so red there means
    // the hook read that tree and green in main means it didn't need to.
    writeFileSync(join(sibling, "package.json"), scripts(1));
    writeFileSync(join(nested, "package.json"), scripts(1));
    const other = join(dir, "other");
    mkdirSync(other);
    git(other, "init", "-q");
    writeFileSync(join(other, "package.json"), scripts(1));
    const hook = (cd: string) =>
      Bun.spawnSync([process.execPath, new URL("../push-gate.ts", import.meta.url).pathname], {
        stdin: Buffer.from(JSON.stringify({ cwd: main, tool_input: { command: `cd ${cd} && git push` } })),
        env: { ...process.env, CLAUDE_PROJECT_DIR: main },
      }).exitCode;
    assert.equal(hook(main), 0, "main's own gates pass");
    assert.equal(hook(sibling), 2, "a sibling worktree's failing gates hold its push");
    assert.equal(hook(nested), 2, "a nested worktree is gated on its own tree, not main's");
    assert.equal(hook(other), 0, "another repo's push isn't this repo's to hold");
    assert.equal(gateRoot(join(dir, "missing"), main), null, "nor is a directory that isn't a checkout");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
