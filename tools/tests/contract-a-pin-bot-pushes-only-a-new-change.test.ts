import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ROOT, assert, test } from "./contract-shared.ts";
import { alreadyPushed } from "../push-bot-branch.ts";

const PINS = "alpha 1\nbeta 1\ngamma 1\ndelta 1\nepsilon 1\nzeta 1\neta 1\ntheta 1\n";

test("a pin bot skips the push only for the same change with a green validate", () => {
  const dir = mkdtempSync(join(tmpdir(), "push-bot-branch-"));
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8", stdio: "pipe" }).trim();
  const origin = join(dir, "origin.git"),
    bot = join(dir, "bot");
  const commit = (file: string, text: string) => {
    writeFileSync(join(bot, file), text);
    git(bot, "add", "-A");
    git(bot, "commit", "-q", "-m", file);
  };
  const asked: string[] = [];
  const says = (answer: boolean) => (sha: string) => {
    asked.push(sha);
    return answer;
  };
  try {
    git(dir, "init", "-q", "--bare", origin);
    git(dir, "init", "-q", "-b", "main", bot);
    git(bot, "remote", "add", "origin", origin);
    commit("pins", PINS);
    assert.equal(alreadyPushed(bot, "chore/pin", says(true)), null, "a branch that doesn't exist yet is pushed");

    git(bot, "checkout", "-q", "-B", "chore/pin");
    commit("pins", PINS.replace("theta 1", "theta 2"));
    git(bot, "push", "-q", "origin", "chore/pin");
    const pushed = git(bot, "rev-parse", "HEAD");

    // main moves in another file and in a line far from the pin; the rebuilt commit has a new sha and the same patch.
    git(bot, "checkout", "-q", "main");
    commit("README", "news");
    commit("pins", PINS.replace("alpha 1", "alpha 1\nalpha.5 1"));
    const main = git(bot, "rev-parse", "HEAD");
    commit("pins", PINS.replace("alpha 1", "alpha 1\nalpha.5 1").replace("theta 1", "theta 2"));
    assert.notEqual(git(bot, "rev-parse", "HEAD"), pushed);
    asked.length = 0;
    assert.equal(alreadyPushed(bot, "chore/pin", says(true)), `chore/pin already carries this change at ${pushed.slice(0, 8)}, and validate passed there`);
    assert.deepEqual(asked, [pushed], "validate is read on the pushed commit");
    assert.equal(alreadyPushed(bot, "chore/pin", says(false)), null, "a red or running validate is pushed again");
    const unreadable = () => {
      throw new Error("gh: 503");
    };
    assert.equal(alreadyPushed(bot, "chore/pin", unreadable), null, "no answer from GitHub is pushed");

    git(bot, "reset", "-q", "--hard", main);
    commit("pins", PINS.replace("theta 1", "theta 3"));
    assert.equal(alreadyPushed(bot, "chore/pin", says(true)), null, "a new version is pushed");

    // The line beside the pin moved on main, which is where the pushed branch would conflict.
    git(bot, "reset", "-q", "--hard", main);
    commit("pins", PINS.replace("eta 1\ntheta", "eta 2\ntheta"));
    commit("pins", PINS.replace("eta 1\ntheta 1", "eta 2\ntheta 2"));
    assert.equal(alreadyPushed(bot, "chore/pin", says(true)), null, "a moved context line is pushed");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the deps and wrangler pin workflows push through push-bot-branch with a token that reads checks", () => {
  for (const file of ["deps-pin.yml", "wrangler-pin.yml"]) {
    const text = readFileSync(new URL(`.github/workflows/${file}`, ROOT), "utf8");
    assert.doesNotMatch(text, /git push|git -c \S+ push/, file);
    assert.equal(text.match(/^ +bun tools\/push-bot-branch\.ts "\$BRANCH"$/gm)?.length, 1, file);
    assert.equal(text.match(/^ +CHECKS_TOKEN: \$\{\{ github\.token \}\}$/gm)?.length, 1, file);
    assert.equal(text.match(/^ +checks: read # push-bot-branch/gm)?.length, 1, file);
  }
});
