// Claude Code hook: before an agent runs `git push` or `gh pr create`, run the
// cheap half of `validate` on the tree and block the command when any of it
// fails, so the failure costs 7 seconds here instead of a CI round trip.
//
// Registered in .claude/settings.json on PreToolUse for Bash. Exit code 2
// blocks the tool call and hands stderr to the agent.
//
// Why these five: of the 55 failed CI runs in October 2026, 28 failed one of
// them, and every one of those reproduces locally. format:check alone failed
// #1468 and #1469, whose edits went through sed and perl, where the format hook
// never sees them. Together they take about 7 s in parallel, most of it lint;
// the contract suite (44 s) stays CI's.
//
// It checks the working tree of the worktree the push runs from (a sibling or
// nested worktree of this repo included) rather than the commits being pushed,
// so an uncommitted edit counts. That.s the cheaper read and, in a worktree an
// agent owns, the same tree. SKIP_PUSH_GATE=1 anywhere in the command skips it, for a
// push that has to go out red (a branch CI should see fail, a WIP save).
// A bug in the hook never blocks a push: anything thrown exits 0.
//
// A tree that passed once passes again, so a passing run is remembered by the
// working tree's git tree id plus the bun that ran it, in this worktree's git
// dir. Agents re-push an unchanged tree after a rebase, a PR body edit or a
// second remote, and each of those paid the full gate again.

import { execFileSync, spawn } from "node:child_process";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseHookInput } from "./lib/hook-input.ts";

export const GATES = ["format:check", "typecheck", "pages:check", "derive:check", "lint"];

const PUSH = /^(?:\w+=\S*\s+)*(?:rtk\s+)?git\s+(?:-C\s+(\S+)\s+)?push\b/;
const PR_CREATE = /^(?:\w+=\S*\s+)*(?:rtk\s+)?gh\s+pr\s+create\b/;

const unquote = (s: string) => s.replace(/^(['"])(.*)\1$/, "$2").replace(/^(?:~|\$HOME)(?=\/|$)/, homedir());

/**
 * The directory a push in `command` runs from, or null when it isn't a push.
 * Follows `cd` and `git -C` through a chain of `&&`, `;` and `||`, so
 * gateRoot can tell a push to another repo from one in this repo.
 */
export function pushDir(command: string, cwd: string): string | null {
  if (/\bSKIP_PUSH_GATE=1\b/.test(command)) return null;
  let dir = cwd;
  for (const raw of command.split(/&&|\|\||;|\n/)) {
    const seg = raw.trim();
    const cd = /^cd\s+(\S+)$/.exec(seg);
    if (cd) {
      dir = resolve(dir, unquote(cd[1]));
      continue;
    }
    const push = PUSH.exec(seg);
    if (push && !/\s(?:--delete|-d)\b/.test(seg)) {
      const at = push[1] ? resolve(dir, unquote(push[1])) : dir;
      return at;
    }
    if (PR_CREATE.test(seg)) return dir;
  }
  return null;
}

/**
 * The worktree a push from `dir` would publish, when it's a checkout of the
 * same repo as `root`; otherwise null. The gates read that worktree's tree, so
 * a push from a sibling or nested worktree is held to its own files.
 */
export function gateRoot(dir: string, root: string): string | null {
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", ["-C", cwd, "rev-parse", "--path-format=absolute", ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  try {
    if (realpathSync(git(dir, "--git-common-dir")) !== realpathSync(git(root, "--git-common-dir"))) return null;
    return git(dir, "--show-toplevel");
  } catch {
    // Not a git checkout (or not there at all): nothing of this repo's to hold.
    return null;
  }
}

type Result = { gate: string; code: number; out: string };

function run(gate: string, root: string): Promise<Result> {
  return new Promise((done) => {
    const child = spawn(process.execPath, ["run", gate], { cwd: root, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (out += d));
    const timer = setTimeout(() => child.kill(), 90_000);
    child.on("close", (code) => {
      clearTimeout(timer);
      done({ gate, code: code ?? 1, out });
    });
  });
}

/** The message that blocks the push, or null when every gate passed. */
export function verdict(results: Result[]): string | null {
  const failed = results.filter((r) => r.code !== 0);
  if (!failed.length) return null;
  const tail = (s: string) => s.trimEnd().split("\n").slice(-20).join("\n");
  return [
    `push gate: ${failed.map((r) => r.gate).join(", ")} failed on this tree, so CI's validate would too.`,
    ...failed.map((r) => `\n== bun run ${r.gate} ==\n${tail(r.out)}`),
    `\nFix it and push again (\`bun run format\` fixes format:check). SKIP_PUSH_GATE=1 in the command skips the gate.`,
  ].join("\n");
}

/**
 * The git tree id of what the gates would read: tracked and untracked files,
 * staged or not, less what .gitignore drops. Built in a copy of the index, so
 * the real one never moves. It writes blobs for changed files into the object
 * store, which gc collects like any other loose object.
 */
export function treeId(root: string): string {
  const git = (args: string[], env?: NodeJS.ProcessEnv) => execFileSync("git", args, { cwd: root, env, encoding: "utf8" }).trim();
  const dir = mkdtempSync(join(tmpdir(), "push-gate-"));
  try {
    const index = resolve(root, git(["rev-parse", "--git-path", "index"]));
    const scratch = join(dir, "index");
    if (existsSync(index)) {
      copyFileSync(index, scratch);
      // The copy keeps the index's mtime, so git's racy-entry check still
      // rehashes a file written in the same timestamp tick as the index.
      // A fresh mtime made add trust stale stat data (CI run 45103283509).
      const { atime, mtime } = statSync(index);
      utimesSync(scratch, atime, mtime);
    }
    const env = { ...process.env, GIT_INDEX_FILE: scratch };
    git(["add", "-A"], env);
    return git(["write-tree"], env);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const MEMO_LINES = 50;
const memoFile = (root: string) => resolve(root, execFileSync("git", ["rev-parse", "--git-path", "push-gate-passed"], { cwd: root, encoding: "utf8" }).trim());
const readMemo = (file: string) => (existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean) : []);

export function passedBefore(file: string, key: string): boolean {
  return readMemo(file).includes(key);
}

export function remember(file: string, key: string) {
  writeFileSync(file, [...readMemo(file).filter((k) => k !== key), key].slice(-MEMO_LINES).join("\n") + "\n");
}

if (import.meta.main) {
  try {
    const input = parseHookInput(JSON.parse(readFileSync(0, "utf8")));
    const root = process.env.CLAUDE_PROJECT_DIR || input.cwd || process.cwd();
    const command = input.tool_input?.command ?? "";
    const dir = pushDir(command, input.cwd ?? root);
    const tree = dir && gateRoot(dir, root);
    if (tree) {
      const memo = memoFile(tree);
      const key = `${treeId(tree)} bun-${Bun.version}`;
      if (!passedBefore(memo, key)) {
        const message = verdict(await Promise.all(GATES.map((g) => run(g, tree))));
        if (message) {
          process.stderr.write(message + "\n");
          process.exit(2);
        }
        remember(memo, key);
      }
    }
  } catch {
    // Fall through: a broken gate must not hold every push hostage.
  }
  process.exit(0);
}
