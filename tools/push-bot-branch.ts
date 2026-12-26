#!/usr/bin/env bun
// push-bot-branch.ts: force-push HEAD to a pin bot's branch, unless the branch
// already carries the same change with a green `validate`.
//
//   bun tools/push-bot-branch.ts chore/deps-minifiers
//
// deps-pin.yml and wrangler-pin.yml rebuild their one commit on main's tip every
// night, and again whenever a merge moves a file they write. Until 2026-12-26
// each rebuild was pushed even when the change was the one already there, and a
// push starts CI over. Replayed over the 146 CI runs those branches started in
// the 30 days before, this rule skips 24, worth 296 CI job-minutes.
//
// Same means the same `git patch-id`, which reads the changed lines and their
// context and ignores line numbers and the parent commit. A context line that
// moved on main changes the id, so a branch about to conflict is still pushed.
// A red, running or unreadable `validate` pushes too, so a flake gets its
// nightly retry. Any failure on the way to the answer pushes.
//
// For CI checkouts only: the --depth fetch would turn a full clone shallow.
import { execFileSync } from "node:child_process";

const git = (root: string, args: string[], input?: string) => execFileSync("git", args, { cwd: root, encoding: "utf8", input, maxBuffer: 256 << 20 });

/** The patch-id of `commit` against its first parent. */
export function patchId(root: string, commit: string): string {
  const id = git(root, ["patch-id", "--stable"], git(root, ["diff-tree", "-p", "--no-ext-diff", `${commit}^`, commit])).split(" ")[0];
  if (!id) throw new Error(`${commit} changes nothing`);
  return id;
}

/** Why the push can be skipped, or null to push. `validated` answers for one commit on GitHub. */
export function alreadyPushed(root: string, branch: string, validated: (sha: string) => boolean): string | null {
  try {
    git(root, ["fetch", "--quiet", "--depth=2", "--no-tags", "origin", `refs/heads/${branch}`]);
    const pushed = git(root, ["rev-parse", "FETCH_HEAD"]).trim();
    if (patchId(root, pushed) !== patchId(root, "HEAD")) return null;
    return validated(pushed) ? `${branch} already carries this change at ${pushed.slice(0, 8)}, and validate passed there` : null;
  } catch (error) {
    console.error(
      `push-bot-branch: pushing, because the branch couldn't be compared: ${error instanceof Error ? error.message.split("\n")[0] : String(error)}`,
    );
    return null;
  }
}

/** Whether the newest `validate` check run on `sha` succeeded. */
function validateSucceeded(sha: string): boolean {
  const conclusions = execFileSync(
    "gh",
    ["api", `repos/${process.env.GITHUB_REPOSITORY}/commits/${sha}/check-runs?check_name=validate&filter=latest`, "--jq", "[.check_runs[].conclusion]"],
    { encoding: "utf8", timeout: 30_000, env: { ...process.env, GH_TOKEN: process.env.CHECKS_TOKEN } },
  );
  const seen: (string | null)[] = JSON.parse(conclusions);
  return seen.length > 0 && seen.every((c) => c === "success");
}

if (import.meta.main) {
  const branch = process.argv[2];
  if (!branch?.startsWith("chore/")) throw new Error(`push-bot-branch takes a chore/ branch, got ${branch ?? "nothing"}`);
  const skip = alreadyPushed(process.cwd(), branch, validateSucceeded);
  if (skip) console.log(`push-bot-branch: not pushing; ${skip}`);
  else execFileSync("git", ["-c", "core.hooksPath=/dev/null", "push", "--force", "origin", `HEAD:refs/heads/${branch}`], { stdio: "inherit" });
}
