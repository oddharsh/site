// ── stop gate: a cloud session can't finish on a red check:fast ─────────────
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assert, test } from "./contract-shared.ts";
import { MAX_BLOCKS, SCRIPT, countBlock, inCloud, verdict } from "../stop-gate.ts";

const HOOK = new URL("../stop-gate.ts", import.meta.url).pathname;

/** A git repo whose check:fast prints `marker`, logs the run to `log` (outside the tree) and exits `code`. */
function repo(code: number, marker: string, log: string): string {
  const dir = mkdtempSync(join(tmpdir(), "stop-gate-"));
  const pkg = { name: "t", private: true, scripts: { [SCRIPT]: `echo ${marker}; echo run >> ${log}; exit ${code}` } };
  writeFileSync(join(dir, "package.json"), JSON.stringify(pkg));
  const git = (...a: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...a], { cwd: dir });
  git("init", "-q");
  git("add", "-A");
  git("commit", "-qm", "base");
  return dir;
}

function stop(dir: string, env: Record<string, string>, session = "s1") {
  const r = spawnSync(process.execPath, [HOOK], {
    input: JSON.stringify({ session_id: session, cwd: dir }),
    env: { ...process.env, CLAUDE_CODE_REMOTE: "", ...env, CLAUDE_PROJECT_DIR: dir },
    encoding: "utf8",
  });
  return { code: r.status, err: r.stderr };
}

test("stop gate: runs only in a cloud session", () => {
  assert.equal(inCloud({ CLAUDE_CODE_REMOTE: "true" }), true);
  assert.equal(inCloud({ CLAUDE_CODE_REMOTE: "false" }), false);
  assert.equal(inCloud({}), false);
});

test("stop gate: says nothing on a pass, and the failing output's tail on a fail", () => {
  assert.equal(verdict(0, "anything", 1), null);
  const msg = verdict(1, "line 1\nsrc/x.ts(1,1): error TS2322\n", 2) ?? "";
  assert.match(msg, /check:fast failed \(block 2 of 3 this session\)/);
  assert.match(msg, /TS2322/);
});

test("stop gate: counts consecutive blocks per session, and a pass clears them", () => {
  const dir = mkdtempSync(join(tmpdir(), "stop-gate-count-"));
  const file = join(dir, "blocks");
  try {
    assert.equal(countBlock(file, "a", false), 1);
    assert.equal(countBlock(file, "a", false), 2);
    assert.equal(countBlock(file, "b", false), 1, "another session keeps its own count");
    assert.equal(countBlock(file, "a", true), 0);
    assert.equal(countBlock(file, "a", false), 1);
    assert.equal(readFileSync(file, "utf8"), "b 1\na 1\n");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("stop gate: is registered on Stop with room for a cold check:fast", () => {
  const settings = JSON.parse(readFileSync(new URL("../../.claude/settings.json", import.meta.url), "utf8"));
  const hook = settings.hooks.Stop?.[0]?.hooks?.[0];
  assert.match(hook?.command ?? "", /tools\/stop-gate\.ts/);
  assert.equal(hook?.timeout, 600);
  const { scripts } = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8"));
  assert.ok(scripts[SCRIPT], `${SCRIPT} is not a script`);
});

test("stop gate: end to end, refuses a red stop, lets a green one through, and gives up after the cap", () => {
  const logs = mkdtempSync(join(tmpdir(), "stop-gate-log-"));
  const runs = (name: string) => (existsSync(join(logs, name)) ? readFileSync(join(logs, name), "utf8").split("\n").filter(Boolean).length : 0);
  const red = repo(1, "RED_MARKER", join(logs, "red"));
  const green = repo(0, "GREEN_MARKER", join(logs, "green"));
  try {
    const local = stop(red, {});
    assert.equal(local.code, 0, "outside the cloud it never runs");
    assert.equal(local.err, "");
    assert.equal(runs("red"), 0);

    const onMain = repo(1, "RED_MARKER", join(logs, "on-main"));
    execFileSync("git", ["update-ref", "refs/remotes/origin/main", "HEAD"], { cwd: onMain });
    assert.equal(stop(onMain, { CLAUDE_CODE_REMOTE: "true" }).code, 0, "a tree origin/main already holds isn't checked");
    assert.equal(runs("on-main"), 0);
    rmSync(onMain, { recursive: true, force: true });

    for (let block = 1; block <= MAX_BLOCKS; block++) {
      const r = stop(red, { CLAUDE_CODE_REMOTE: "true" });
      assert.equal(r.code, 2, `block ${block} refuses the stop`);
      assert.match(r.err, /RED_MARKER/);
      assert.match(r.err, new RegExp(`block ${block} of ${MAX_BLOCKS}`));
    }
    const capped = stop(red, { CLAUDE_CODE_REMOTE: "true" });
    assert.equal(capped.code, 0, "the stop after the cap goes through");
    assert.match(capped.err, /still fails after 3 tries/);
    assert.equal(stop(red, { CLAUDE_CODE_REMOTE: "true" }, "s2").code, 2, "a new session starts its own count");

    const pass = stop(green, { CLAUDE_CODE_REMOTE: "true" });
    assert.equal(pass.code, 0);
    assert.equal(pass.err, "");
    assert.equal(stop(green, { CLAUDE_CODE_REMOTE: "true" }).code, 0);
    assert.equal(runs("green"), 1, "a tree that passed isn't checked again");
    writeFileSync(join(green, "new.txt"), "edit\n");
    assert.equal(stop(green, { CLAUDE_CODE_REMOTE: "true" }).code, 0);
    assert.equal(runs("green"), 2, "an edit makes a new tree, which is checked");
  } finally {
    for (const d of [red, green, logs]) rmSync(d, { recursive: true, force: true });
  }
});
