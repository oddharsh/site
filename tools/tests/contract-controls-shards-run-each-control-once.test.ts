// ── controls shards run each control once ───────────────────────────────────
// CI splits `bun run controls` across runners with --shard=<i>/<n>
// (shard() in tools/lib/controls.ts). A control no shard picks up never runs,
// and nothing else would notice: each shard still prints "N/N caught". A check
// split across shards runs its baseline twice. This holds the split to both,
// holds ci.yml's matrix to every shard of its count, and holds a shard the
// split left empty to a clean exit, since a narrow diff often reaches one check.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { CONTROLS, shard, slowControls } from "../lib/controls.ts";
import type { Control } from "../lib/controls.ts";

const fixture = (id: string, run: string[]): Control => ({ id, plants: id, mutations: [], run, expect: /x/ });

test("checks go heaviest first to the lightest shard, each with all of its controls", () => {
  // tools/y.ts: 1 + 2 / 4 + 2 / 4 = 2; tools/x.ts: 1 + 2 / 4; each test file: 1 / 4.
  const controls = [
    fixture("a", ["bun", "tools/x.ts"]),
    fixture("b", ["bun", "tools/y.ts"]),
    fixture("c", ["bun", "tools/y.ts"]),
    fixture("d", ["bun", "test", "p"]),
    fixture("e", ["bun", "test", "q"]),
  ];
  assert.deepEqual(
    shard(controls, 1, 2).map((c) => c.id),
    ["b", "c"],
  );
  assert.deepEqual(
    shard(controls, 2, 2).map((c) => c.id),
    ["a", "d", "e"],
  );
  assert.deepEqual(
    shard(controls, 1, 1).map((c) => c.id),
    ["a", "b", "c", "d", "e"],
  );
});

test("the shards of every count run each control exactly once and never split a check", () => {
  for (const count of [1, 2, 3, 4]) {
    const shards = Array.from({ length: count }, (_, i) => shard(CONTROLS, i + 1, count));
    assert.deepEqual(
      shards
        .flat()
        .map((c) => c.id)
        .sort(),
      CONTROLS.map((c) => c.id).sort(),
      `the ${count} shards don't run every control exactly once`,
    );
    const owner = new Map<string, number>();
    shards.forEach((s, i) =>
      s.forEach((c) => {
        const check = c.run.join(" ");
        assert.equal(owner.get(check) ?? i, i, `\`${check}\` runs in shards ${owner.get(check)! + 1} and ${i + 1} of ${count}`);
        owner.set(check, i);
      }),
    );
  }
});

test("ci.yml's matrix names every shard of its count, on a push and a pull request alike", () => {
  const ci = readFileSync(new URL("../../.github/workflows/ci.yml", import.meta.url), "utf8");
  const line = ci.match(/\n {8}shard: \$\{\{ fromJSON\(github\.event_name == 'pull_request' && '(\[.*?\])' \|\| '(\[.*?\])'\) \}\}\n/);
  assert.ok(line, "the controls job's shard matrix moved; read it again here");
  for (const [event, list] of [
    ["a pull request", line[1]],
    ["a push", line[2]],
  ]) {
    const shards: string[] = JSON.parse(list);
    const count = shards.length;
    assert.ok(count > 1, `the controls run in more than one shard on ${event}`);
    assert.deepEqual(
      shards,
      Array.from({ length: count }, (_, i) => `${i + 1}/${count}`),
      `the matrix for ${event} must list each shard 1..n of n once`,
    );
  }
  assert.match(ci, /\n {8}run: bun run controls -- --shard=\$\{\{ matrix\.shard \}\} \$PICK\n/);
});

test("CI timing estimates still refer to live controls and start costly mutations first", () => {
  const ids = new Set(CONTROLS.map((c) => c.id));
  for (const id of Object.keys(slowControls)) assert.ok(ids.has(id), "remove stale timing for " + id);
  const [left, right] = [1, 2].map((n) => shard(CONTROLS, n, 2));
  for (const group of [left, right]) {
    const times = group.map((c) => slowControls[c.id]?.[1] ?? (c.run.includes("test") ? 1 : 2));
    assert.deepEqual(
      times,
      [...times].sort((a, b) => b - a),
    );
  }
});

test("a shard the split leaves empty exits 0 by name, and the shard that holds the control keeps it", () => {
  const [only] = CONTROLS;
  assert.deepEqual(
    shard([only], 1, 2).map((c) => c.id),
    [only.id],
  );
  assert.deepEqual(shard([only], 2, 2), []);
  const run = spawnSync("bun", ["tools/controls.ts", "--shard=2/2", only.id], {
    cwd: new URL("../..", import.meta.url),
    encoding: "utf8",
  });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout, `controls: shard 2/2 holds none of the 1 control(s) selected; the other shards run them\n`);
});
