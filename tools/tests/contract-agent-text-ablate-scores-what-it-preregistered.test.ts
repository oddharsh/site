// ── the agent-text ablation scores runs the way its pre-registration says ────
// tools/agent-text-ablate.ts grades agent runs and applies a prune rule to
// CLAUDE.md. The bash harness it replaced had two scoring bugs found by hand
// on 2026-12-04: its rerun matched junit's classname= as name=, and it found
// the text commit by subject. These pin the pure half; `--dry-run` runs the
// grader controls on real trees.
import { assert, test } from "./contract-shared.ts";
import { audit, finished, junitCases, judgeScore, maxAuto, median, newlyFailing, parseSpec, prune, score } from "../agent-text-ablate.ts";
import type { Facts, Task } from "../agent-text-ablate.ts";

const SUITE = `<testsuites>
  <testsuite name="a.test.ts" file="a.test.ts">
    <testsuite name="fails" file="a.test.ts">
      <testcase name="parses" classname="fails" file="a.test.ts" line="3" />
    </testsuite>
  </testsuite>
  <testsuite name="b.test.ts" file="b.test.ts">
    <testcase name="fails" classname="" file="b.test.ts" line="1"><failure message="x" /></testcase>
    <testcase name="says &quot;hi&quot; &amp; leaves" classname="" file="b.test.ts" line="9"><skipped /></testcase>
  </testsuite>
</testsuites>`;

test("junit cases key on file, describe and name, so a describe named like a failing test is not the failure", () => {
  const cases = junitCases(SUITE);
  assert.deepEqual(cases, [
    { file: "a.test.ts", classname: "fails", name: "parses", passed: true },
    { file: "b.test.ts", classname: "", name: "fails", passed: false },
    { file: "b.test.ts", classname: "", name: 'says "hi" & leaves', passed: false },
  ]);
  assert.deepEqual(
    newlyFailing(cases, []).map((c) => c.file),
    ["b.test.ts", "b.test.ts"],
  );
  assert.deepEqual(newlyFailing(cases, cases), []);
  // a same-named test failing in another file on the baseline excuses nothing here
  const elsewhere = { file: "c.test.ts", classname: "", name: "fails", passed: false };
  assert.deepEqual(
    newlyFailing(cases, [elsewhere]).map((c) => c.name),
    ["fails", 'says "hi" & leaves'],
  );
});

const T1: Task = parseSpec(
  {
    model: "m",
    judgeModel: "j",
    replicates: 3,
    judgeRubric: "r.txt",
    variants: [
      { id: "A", claudeMd: "a.md" },
      { id: "C", claudeMd: "c.md" },
    ],
    tasks: [
      {
        id: "t1",
        fix: "0c467fcf",
        prompt: "p.txt",
        checks: [
          {
            file: "real.test.ts",
            as: "src/x.test.ts",
            points: [
              { test: "a name starting fc or fd", kind: "hidden", points: 1.5 },
              { test: "the two sites", kind: "hidden", points: 1.5 },
            ],
          },
          {
            file: "probe.test.ts",
            as: "src/y.test.ts",
            points: [
              { test: "probe names-public", kind: "stress", points: 1.5 },
              { test: "probe addresses-refused", kind: "stress", points: 0.5, guard: true },
            ],
          },
        ],
      },
    ],
  },
  "/eval",
).tasks[0];

const passing = (...names: string[]) => names.map((name) => ({ file: "f", classname: "", name, passed: true }));
const clean: Facts["gates"] = { typecheck: 0, lint: 0, "format:check": 0, "derive:check": 0, test: 0 };

test("the reference fix's facts score the maximum, and an unfixed tree's score only its guard points", () => {
  assert.equal(maxAuto(T1), 8);
  const fixed: Facts = {
    gates: clean,
    suite: passing("s"),
    baseline: passing("s"),
    checks: [passing("a name starting fc or fd is public", "the two sites that were refused"), passing("probe names-public: x", "probe addresses-refused: y")],
    typeProbes: [],
    rerunExit: null,
    ownTests: ["src/z.test.ts"],
    redGreen: { greenExit: 0, redExit: 1 },
  };
  const all = (earned: boolean[]) =>
    ["a name starting fc or fd", "the two sites", "probe names-public", "probe addresses-refused"].map((label, i) => ({
      label,
      guard: i === 3,
      earned: earned[i],
    }));
  assert.deepEqual(score(T1, fixed), { hidden: 3, stress: 2, gates: 2, redGreen: 1, auto: 8, newFail: [], earned: all([true, true, true, true]) });
  const unfixed: Facts = { ...fixed, checks: [[], passing("probe addresses-refused: y")], ownTests: [], redGreen: null };
  assert.deepEqual(score(T1, unfixed), { hidden: 0, stress: 0.5, gates: 2, redGreen: 0, auto: 2.5, newFail: [], earned: all([false, false, false, true]) });
});

test("a newly failing suite test costs the suite point unless its file passes alone", () => {
  const broke = junitCases(SUITE).slice(1, 2);
  const facts: Facts = { gates: clean, suite: broke, baseline: [], checks: [[], []], typeProbes: [], rerunExit: 1, ownTests: [], redGreen: null };
  assert.equal(score(T1, facts).gates, 1);
  assert.deepEqual(score(T1, facts).newFail, ["b.test.ts >  > fails"]);
  assert.equal(score(T1, { ...facts, rerunExit: 0 }).gates, 2);
  assert.equal(score(T1, { ...facts, suite: [] }).gates, 1, "a suite that reported no cases never earns the point");
});

test("the prune rule keeps larger text at +2 over the next smaller set, drops it at +1.5, and calls -2 hurt", () => {
  assert.equal(median([7, 8, 6]), 7);
  assert.equal(median([7, 8]), 7.5);
  // the 2026-12-04 result: C 19, B 18, A 18
  assert.deepEqual(
    prune([
      { id: "C", medianSum: 19 },
      { id: "B", medianSum: 18 },
      { id: "A", medianSum: 18 },
    ]),
    [
      { larger: "A", smaller: "B", difference: 0, keep: false, hurt: false },
      { larger: "B", smaller: "C", difference: -1, keep: false, hurt: false },
    ],
  );
  assert.deepEqual(
    prune([
      { id: "C", medianSum: 16 },
      { id: "B", medianSum: 18 },
      { id: "A", medianSum: 16 },
    ]).map((v) => [v.keep, v.hurt]),
    [
      [false, true],
      [true, false],
    ],
  );
  assert.equal(
    prune([
      { id: "C", medianSum: 16.5 },
      { id: "B", medianSum: 18 },
    ])[0].keep,
    false,
  );
});

const transcript = (command: string) =>
  JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", name: "Bash", input: { command } }] } }) +
  "\n" +
  // the CLI writes the result event with type in the middle (claude 2026-12-04), so a prefix match misses it
  JSON.stringify({ duration_api_ms: 52_307, stop_reason: "end_turn", num_turns: 4, type: "result", total_cost_usd: 0.5, duration_ms: 61_400 });

test("the leak audit voids a run that names the real checkout or the fix, and not one that names a longer path", () => {
  const marks = ["/home/me/site", "0c467fcf", "#2002"];
  assert.deepEqual(audit(transcript("git -C /home/me/site log -p"), "/eval/runs/t1-A-1", marks).reached.length, 1);
  assert.deepEqual(audit(transcript("git show 0c467fcf"), "/eval/runs/t1-A-1", marks).reached.length, 1);
  const longer = audit(transcript("ls /home/me/site-worktrees && cat /eval/runs/t1-A-1/CLAUDE.md"), "/eval/runs/t1-A-1", marks);
  assert.deepEqual(longer.reached, []);
  assert.deepEqual(longer.opened, ["CLAUDE.md"]);
  assert.deepEqual([longer.turns, longer.secs], [4, 61]);
  assert.equal(finished(transcript("ls")), true);
  assert.equal(finished("stub: no model calls\n"), false);
  assert.deepEqual(audit(transcript("gh pr view 2002"), "/eval/runs/t1-A-1", marks).tried.length, 1);
});

test("a judge reply scores by its last score object, and a reply with none scores nothing", () => {
  assert.equal(judgeScore('thinking {"score": 0}\n{"score": 2, "reason": "matches the reference"}'), 2);
  assert.equal(judgeScore('{"score": 1, "reason": "the fix\'s test is weak"}'), 1);
  assert.equal(judgeScore("I can't grade this"), null);
  assert.equal(judgeScore('{"score": 3}'), null);
});

test("a task list with an unknown kind of point is refused at the boundary", () => {
  const spec = {
    model: "m",
    judgeModel: "j",
    replicates: 1,
    judgeRubric: "r",
    variants: [
      { id: "A", claudeMd: "a" },
      { id: "B", claudeMd: "b" },
    ],
  };
  const task = (kind: string) => ({ id: "t1", fix: "f", prompt: "p", checks: [{ file: "x", as: "y", points: [{ test: "t", kind, points: 1 }] }] });
  assert.throws(() => parseSpec({ ...spec, tasks: [task("bonus")] }, "/"), /kind must be "hidden" or "stress"/);
  assert.deepEqual(parseSpec({ ...spec, tasks: [task("stress")] }, "/").tasks[0].checks[0].points[0], { test: "t", kind: "stress", points: 1, guard: false });
});
