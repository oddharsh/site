// ── controls on a pull request plant what the diff reaches ──────────────────
// A pull request runs `bun run controls -- --changed=HEAD^1`, which plants
// only the controls reached() picks from the diff: each whose own file, check
// file or planted file changed, and every one when the runner changed. A
// control it misses goes unplanted until the push after merge. This pins the
// pick, and pins ci.yml to pass --changed on a pull request and never on a push.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { CONTROLS, reached } from "../lib/controls.ts";
import type { Control } from "../lib/controls.ts";

const fixture = (id: string, run: string[], planted: string): Control => ({
  id,
  plants: id,
  mutations: [{ file: planted, find: "a", replace: "b" }],
  run,
  expect: /x/,
});
const controls = [
  fixture("own-file", ["bun", "tools/one.ts"], "src/one.ts"),
  fixture("by-check", ["bun", "test", "./tools/tests/two.test.ts"], "src/two.ts"),
  fixture("by-plant", ["bun", "run", "routes:check"], "src/three.ts"),
];
const ids = (changed: string[]) => reached(controls, changed).map((c) => c.id);

test("a diff reaches a control through its own file, its check file or its planted file", () => {
  assert.deepEqual(ids(["tools/lib/controls/own-file.ts"]), ["own-file"]);
  assert.deepEqual(ids(["tools/tests/two.test.ts"]), ["by-check"]);
  assert.deepEqual(ids(["tools/one.ts"]), ["own-file"]);
  assert.deepEqual(ids(["src/three.ts"]), ["by-plant"]);
  assert.deepEqual(ids(["docs/GOTCHAS.md", "src/four.ts"]), []);
});

test("a diff to the runner reaches every control", () => {
  for (const runner of ["tools/controls.ts", "tools/lib/controls.ts", "tools/lib/clone-tree.ts"])
    assert.deepEqual(ids([runner]), ["own-file", "by-check", "by-plant"], `${runner} changed`);
  assert.equal(reached(CONTROLS, ["tools/controls.ts"]).length, CONTROLS.length);
});

test("ci.yml passes --changed on a pull request and never on a push", () => {
  const ci = readFileSync(new URL("../../.github/workflows/ci.yml", import.meta.url), "utf8");
  const job = ci.slice(ci.indexOf("\n  controls:\n"), ci.indexOf("\n  browser-check:\n"));
  assert.match(job, /\n {10}PICK: \$\{\{ github\.event_name == 'pull_request' && '--changed=HEAD\^1' \|\| '' \}\}\n/);
  assert.match(job, /\n {8}run: bun run controls -- --shard=\$\{\{ matrix\.shard \}\} \$PICK\n/);
  assert.match(job, /\n {10}fetch-depth: 2\n/, "HEAD^1 needs the merge commit's first parent");
});
