// ── the two Bash hooks start bun only for a command they could act on ──
import { assert, test } from "./contract-shared.ts";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { STOPS } from "../conflict-hook.ts";
import { pushDir } from "../push-gate.ts";

const settings = JSON.parse(readFileSync(".claude/settings.json", "utf8"));
const commandFor = (event: string): string => settings.hooks[event].find((h: { matcher: string }) => h.matcher === "Bash").hooks[0].command;

/** Runs the settings.json command with the hook it names stubbed to say it started and exit 2. */
function started(event: string, command: string) {
  const root = mkdtempSync(join(tmpdir(), "hook-when-"));
  try {
    spawnSync("mkdir", [join(root, "tools")]);
    copyFileSync("tools/hook-when.sh", join(root, "tools/hook-when.sh"));
    for (const script of ["push-gate.ts", "conflict-hook.ts"])
      writeFileSync(join(root, "tools", script), `process.stderr.write(require("node:fs").readFileSync(0, "utf8")); process.exit(2);`);
    const input = JSON.stringify({ hook_event_name: event, tool_input: { command } });
    const run = spawnSync("sh", ["-c", commandFor(event)], { input, encoding: "utf8", env: { ...process.env, CLAUDE_PROJECT_DIR: root } });
    if (run.status === 0) return false;
    assert.equal(run.status, 2, `the hook's own exit code comes through: ${run.stderr}`);
    assert.equal(run.stderr, input, "and it read the input byte for byte");
    return true;
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("the push gate starts for every command it would hold, and for no plain one", () => {
  const pushes = [
    "git push",
    "FOO=1 git push -u origin x",
    "rtk git push",
    "cd /tmp && git -C /repo push",
    "git commit -qm 'a \"quoted\" \\\\ é'\ngit push",
    "gh  pr  create --fill",
  ];
  for (const command of pushes) {
    assert.notEqual(pushDir(command, "/x"), null, `${command}: a push, by the gate's own reading`);
    assert.equal(started("PreToolUse", command), true, command);
  }
  for (const command of ["ls -la", "git status --short", "bun test ./tools/tests/"]) assert.equal(started("PreToolUse", command), false, command);
});

test("the conflict hook starts for every git verb that can stop mid-merge, and for no plain one", () => {
  for (const event of ["PostToolUse", "PostToolUseFailure"]) {
    for (const verb of ["merge x", "rebase main", "cherry-pick abc", "pull", "revert abc", "am p.patch", "stash pop", "stash apply"]) {
      const command = `cd /repo && rtk git ${verb}`;
      assert.ok(STOPS.test(command), `${command}: a verb the hook reads`);
      assert.equal(started(event, command), true, `${event}: ${command}`);
    }
    for (const command of ["ls -la", "git status --short"]) assert.equal(started(event, command), false, `${event}: ${command}`);
  }
});
