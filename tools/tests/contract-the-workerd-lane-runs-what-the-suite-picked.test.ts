// ── the workerd lane runs what the suite picked ─────────────────────────────
// On a pull request, validate runs the lane (tools/test-workerd.ts) only on
// the test files the suite's map picked, unless the diff moved the lane's own
// machinery, which no test reads under bun. A push has no map and runs every
// lane test. A narrowed run judges only the gaps of the files it ran, so an
// unrun file's gap can't read as stale. This pins lanePick, gapsRun and the
// ci.yml step that passes the pick.
import { assert, test } from "./contract-shared.ts";
import { readFileSync } from "node:fs";
import { gapsRun, lanePick, MACHINERY } from "../lib/workerd-lane.ts";
import type { Gap } from "../lib/workerd-lane.ts";

test("a pick narrows the lane to its files", () => {
  const { pick, why } = lanePick(["src/worker/tests/a.test.ts", "tools/tests/b.test.ts"], ["src/worker/lens.ts"]);
  assert.deepEqual([...(pick ?? [])], ["src/worker/tests/a.test.ts", "tools/tests/b.test.ts"]);
  assert.equal(why, "the suite picked 2 test file(s)");
  assert.deepEqual([...(lanePick([], ["docs/GOTCHAS.md"]).pick ?? ["unnarrowed"])], []);
});

test("no pick, or a diff to the lane's machinery, runs every lane test", () => {
  assert.equal(lanePick(null, []).pick, null);
  for (const file of MACHINERY) {
    const { pick, why } = lanePick(["tools/tests/b.test.ts"], ["src/worker/lens.ts", file]);
    assert.equal(pick, null, `${file} changed and the lane stayed narrowed`);
    assert.equal(why, `${file} changed, so every lane test runs`);
  }
});

test("a narrowed run judges only the gaps of the files it ran", () => {
  const gap = (test: string): [string, Gap] => [test, { test, cause: "workerd", why: "x" }];
  const gaps = new Map([gap("a.test.ts :: dict"), gap("b.test.ts :: one"), gap("b.test.ts :: two :: nested")]);
  assert.deepEqual([...gapsRun(gaps, ["b.test.ts"]).keys()], ["b.test.ts :: one", "b.test.ts :: two :: nested"]);
  assert.deepEqual([...gapsRun(gaps, []).keys()], []);
});

test("validate passes the suite's pick to the lane on a pull request, and nothing on a push", () => {
  const ci = readFileSync(new URL("../../.github/workflows/ci.yml", import.meta.url), "utf8");
  const job = ci.slice(ci.indexOf("\n  validate:\n"), ci.indexOf("\n  cpu-sweep:\n"));
  assert.match(job, /\n {10}LANE_PICK: \$\{\{ runner\.temp \}\}\/lane-pick\.txt\n/, "the pick stays out of the tree lint and format still read");
  assert.match(
    job,
    /\n {10}PICK: \$\{\{ github\.event_name == 'pull_request' && format\('--pick=\{0\}\/lane-pick\.txt --since=HEAD\^1', runner\.temp\) \|\| '' \}\}\n/,
  );
  assert.match(
    job,
    /\n {10}if \[ -n "\$PICK" \]; then bun tools\/test-inputs\.ts select --map test-inputs\.json --sample 5 > "\$LANE_PICK"; fi\n {10}bun run test:workerd -- \$PICK\n/,
  );
  assert.match(job, /\n {8}run: bun tools\/test-inputs\.ts run --map test-inputs\.json --sample 5\n/, "the lane's pick must be the suite's own selection");
  assert.match(job.slice(0, job.indexOf("Set up Node.js")), /\n {10}fetch-depth: 2\n/, "HEAD^1 needs the merge commit's first parent");
});
