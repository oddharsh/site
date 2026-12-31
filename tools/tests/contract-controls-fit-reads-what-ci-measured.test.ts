// ── controls:fit reads what CI measured ─────────────────────────────────────
// tools/controls-fit.ts refits slowControls from main pushes' controls logs.
// A parse that misses a line leaves that control on the [1, 2] s default,
// which is how the browser checks ran unbalanced until #2359. This pins the
// parse on literal log lines, the cutoff at its edge, the shard loads it
// scores with, and the rewrite of the table block in tools/lib/controls.ts.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fitTable, measure, noteFor, readLog, shardLoads, splice } from "../controls-fit.ts";
import { slowControls } from "../lib/controls.ts";
import type { Control } from "../lib/controls.ts";

const fixture = (id: string, run: string[]): Control => ({ id, plants: id, mutations: [], run, expect: /x/ });

test("a job log gives each check's baseline and each control's planted run, verdict and colour aside", () => {
  const log = [
    "2026-12-19T22:26:08.5186824Z baselines: 44 checks, 270.8s serial",
    "2026-12-19T22:26:08.5190000Z baseline   43.6s  bun tools/build-equivalence.ts --seed 1 --plan island",
    "2026-12-19T22:26:08.5191000Z baseline proven by validate  bun tools/build.ts",
    "2026-12-19T22:27:01.0000000Z \x1b[32mCAUGHT\x1b[0m        build-memo-key-forgets-an-input (153.6s): build-equivalence: step 1",
    "2026-12-19T22:28:01.0000000Z BLIND         shift-reading-skips-recent-input (47.3s): the check passed with the defect in place",
    "2026-12-19T22:31:38.3273290Z controls: 90/90 caught across 47 checks (shard 2/2) in 600.4s",
  ].join("\n");
  assert.deepEqual(readLog(log), {
    baselines: [["bun tools/build-equivalence.ts --seed 1 --plan island", 43.6]],
    controls: [
      ["build-memo-key-forgets-an-input", 153.6],
      ["shift-reading-skips-recent-input", 47.3],
    ],
  });
  assert.deepEqual(readLog("controls: nothing since HEAD^1 touches a control"), { baselines: [], controls: [] });
});

test("medians across logs, a control no log ran left out, and the 5 s cutoff kept at its edge", () => {
  const controls = [
    fixture("slow", ["bun", "tools/slow.ts"]),
    fixture("edge", ["bun", "tools/edge.ts"]),
    fixture("near", ["bun", "tools/near.ts"]),
    fixture("absent", ["bun", "tools/x.ts"]),
  ];
  const logs = [
    "baseline   30.0s  bun tools/slow.ts\nCAUGHT slow (60.0s): x\nbaseline   1.0s  bun tools/edge.ts\nCAUGHT edge (22.0s): x\nbaseline   1.0s  bun tools/near.ts\nCAUGHT near (21.0s): x",
    "baseline   34.0s  bun tools/slow.ts\nCAUGHT slow (64.0s): x",
    "baseline   90.0s  bun tools/slow.ts\nCAUGHT slow (99.0s): x",
  ];
  const measured = measure(logs, controls);
  assert.deepEqual(
    [...measured],
    [
      ["slow", [34, 64]],
      ["edge", [1, 22]],
      ["near", [1, 21]],
    ],
  );
  // edge: |1 - 1| + |22 - 2| / 4 = 5, kept; near: |1 - 1| + |21 - 2| / 4 = 4.75, dropped.
  assert.deepEqual(fitTable(measured, controls), { slow: [34, 64], edge: [1, 22] });
});

test("shard loads cost each check's baseline once plus its planted runs over 4", () => {
  const controls = [fixture("a", ["bun", "tools/a.ts"]), fixture("b", ["bun", "tools/a.ts"]), fixture("c", ["bun", "tools/c.ts"])];
  const measured = new Map<string, [number, number]>([
    ["a", [20, 40]],
    ["b", [20, 8]],
    ["c", [10, 4]],
  ]);
  // tools/a.ts: 20 + 40 / 4 + 8 / 4 = 32 on the heavier shard; tools/c.ts: 10 + 4 / 4 = 11.
  assert.deepEqual(shardLoads(controls, 2, { a: [20, 40], b: [20, 8], c: [10, 4] }, measured), [32, 11]);
  assert.deepEqual(shardLoads(controls, 1, {}, measured), [43]);
});

test("the table block in tools/lib/controls.ts rewrites in place, and twice reads as once", () => {
  const source = readFileSync(new URL("../lib/controls.ts", import.meta.url), "utf8");
  const note = noteFor({ day: "2026-12-19", fitRuns: 6, heldOut: 50547178317, loads: [507.4, 517.6], cutoff: 5 });
  assert.ok(note.startsWith("// slowControls: written by `bun run controls:fit`, so rerun that rather than\n"), note);
  assert.ok(
    note.split("\n").every((l) => l.length <= 80),
    note,
  );
  assert.ok(note.includes("differ by 10 s (507 s against 518 s)"), note);
  const table = { "b-control": [3, 4], "a-control": [1, 2] } as const;
  const once = splice(source, table, note);
  assert.equal(splice(once, table, note), once);
  assert.ok(
    once.includes(
      `${note}export type Timings = Readonly<Record<string, readonly [baseline: number, mutation: number]>>;\nexport const slowControls: Timings = {\n  "a-control": [1, 2],\n  "b-control": [3, 4],\n};\n`,
    ),
  );
  // The file as committed is already in the shape splice writes.
  const current = Object.fromEntries(Object.entries(slowControls));
  const committedNote = source.slice(source.indexOf("// slowControls: written by"), source.indexOf("export type Timings"));
  assert.equal(splice(source, current, committedNote), source);
});
