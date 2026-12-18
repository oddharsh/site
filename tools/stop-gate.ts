// Claude Code hook: when an agent in a cloud session finishes its turn, run
// `bun run check:fast` and send it back to work when that fails, so a cloud
// session doesn't hand back a tree that lint, typecheck, format or the
// contracts it reaches would reject.
//
// Registered in .claude/settings.json on Stop. Exit code 2 refuses the stop
// and hands stderr to the agent. Cloud only (CLAUDE_CODE_REMOTE=true): a
// person at a terminal runs checks when they choose to, and a cloud session
// has nobody watching when it stops.
//
// check:fast measured 2026-12-18 in a cloud container: 47 s with no
// test-inputs.json map (the whole suite, 2,287 tests), 2.5 s on the next run,
// because test:edit reruns only what changed since its last green run. So it
// skips three cases that need no run at all: a tree identical to a commit
// already on origin/main (a session that only answered questions), a tree that
// passed here before (keyed like push-gate.ts), and the fourth consecutive
// block in one session, which it lets through with a note, so a check the
// agent can't fix can't hold the session forever.
//
// A bug in the hook never refuses a stop: anything thrown exits 0, and the
// push gate and `validate` still run. That departs from the Claude Code blog's
// advice (2026-12-16) to turn a broken Stop hook into exit 2, because a hook
// that blocks every stop on its own bug is worse here than one missed check.

import { execFileSync, spawn } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { passedBefore, remember, treeId } from "./push-gate.ts";

export const SCRIPT = "check:fast";
export const MAX_BLOCKS = 3;
const TIMEOUT_MS = 540_000; // under the 600 s hook timeout in settings.json

type StopInput = { session_id?: string; cwd?: string };

/** Whether this stop should run the check at all. */
export function inCloud(env: Record<string, string | undefined>): boolean {
  return env.CLAUDE_CODE_REMOTE === "true";
}

/** The message that refuses the stop, or null when the check passed. */
export function verdict(code: number, out: string, block: number): string | null {
  if (code === 0) return null;
  const tail = out.trimEnd().split("\n").slice(-30).join("\n");
  return [
    `stop gate: bun run ${SCRIPT} failed (block ${block} of ${MAX_BLOCKS} this session). Fix it before finishing.`,
    "",
    tail,
    "",
    "`bun run format` fixes format:check. If the failure isn't from this session's edits, say so in your reply instead.",
  ].join("\n");
}

/**
 * How many times in a row this session's stop has been refused, after
 * recording this one. A pass clears the count. Kept in one line per session.
 */
export function countBlock(file: string, session: string, passed: boolean): number {
  const lines = existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean) : [];
  const others = lines.filter((l) => !l.startsWith(`${session} `));
  const prior = Number(lines.find((l) => l.startsWith(`${session} `))?.split(" ")[1] ?? 0);
  const next = passed ? 0 : prior + 1;
  writeFileSync(file, [...others.slice(-49), ...(next ? [`${session} ${next}`] : [])].join("\n") + "\n");
  return next;
}

const git = (root: string, ...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();

/** True when the working tree is a commit origin/main already holds: nothing here to check. */
function unchangedFromMain(root: string, tree: string): boolean {
  try {
    execFileSync("git", ["merge-base", "--is-ancestor", "HEAD", "origin/main"], { cwd: root, stdio: "ignore" });
    return tree === git(root, "rev-parse", "HEAD^{tree}");
  } catch {
    return false; // HEAD isn't on origin/main, or there is no origin/main
  }
}

function run(root: string): Promise<{ code: number; out: string }> {
  return new Promise((done) => {
    const child = spawn(process.execPath, ["run", SCRIPT], { cwd: root, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (out += d));
    const timer = setTimeout(() => child.kill(), TIMEOUT_MS);
    child.on("close", (code) => {
      clearTimeout(timer);
      done({ code: code ?? 1, out });
    });
  });
}

if (import.meta.main) {
  try {
    const input = JSON.parse(readFileSync(0, "utf8")) as StopInput;
    const root = process.env.CLAUDE_PROJECT_DIR || input.cwd || process.cwd();
    if (inCloud(process.env)) {
      const tree = treeId(root);
      const memo = resolve(root, git(root, "rev-parse", "--git-path", "stop-gate-passed"));
      const key = `${tree} bun-${Bun.version}`;
      if (!unchangedFromMain(root, tree) && !passedBefore(memo, key)) {
        const { code, out } = await run(root);
        const blocks = resolve(root, git(root, "rev-parse", "--git-path", "stop-gate-blocks"));
        const block = countBlock(blocks, input.session_id ?? "unknown", code === 0);
        if (code === 0) remember(memo, key);
        else if (block > MAX_BLOCKS) {
          process.stderr.write(`stop gate: ${SCRIPT} still fails after ${MAX_BLOCKS} tries; letting this stop through. CI's validate will catch it.\n`);
        } else {
          process.stderr.write(verdict(code, out, block) + "\n");
          process.exit(2);
        }
      }
    }
  } catch {
    // Fall through: a broken gate must not hold every stop hostage.
  }
  process.exit(0);
}
