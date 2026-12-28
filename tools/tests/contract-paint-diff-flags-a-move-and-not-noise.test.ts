// ── paint:diff flags a move and not noise ───────────────────────────────────
// tools/lib/paint-diff.ts calls a page's FCP or CLS moved when the paired loads
// lean one way past a sign test AND the median change clears a floor. Each half
// alone would flag too much: a consistent 3 ms is real and not worth a PR
// comment, and one 400 ms outlier is a big median-free number from a GC.
import assert from "node:assert/strict";
import { test } from "node:test";
import { FLOOR, P_MAX, commonestShifter, controlMisses, median, placeboRead, placeboSlice, readControl, signTest, verdict } from "../lib/paint-diff.ts";

test("the sign test gives the exact two-sided binomial tail", () => {
  assert.equal(signTest(9, 0), 2 / 512);
  assert.equal(signTest(0, 9), 2 / 512);
  assert.equal(signTest(8, 1), 20 / 512);
  assert.equal(signTest(7, 2), 92 / 512);
  assert.equal(signTest(0, 0), 1);
  assert.equal(signTest(3, 3), 1);
  assert.ok(signTest(5, 0) >= P_MAX, "five pairs cannot validate a planted move");
  assert.ok(signTest(6, 0) < P_MAX, "six agreeing pairs can validate a planted move");
});

test("median takes the middle, or the mean of the middle two", () => {
  assert.equal(median([3, 1, 2]), 2);
  assert.equal(median([4, 1, 3, 2]), 2.5);
  assert.throws(() => median([]), /median of nothing/);
});

test("FCP 20 ms later in 9 of 9 pairs is moved; the same split at 15 ms is under the floor", () => {
  const base = [300, 310, 305, 320, 298, 302, 315, 307, 311];
  const later = verdict(
    "fcp",
    base,
    base.map((b) => b + 20),
  );
  assert.deepEqual(later, { base: 307, head: 327, delta: 20, higher: 9, lower: 0, p: 2 / 512, moved: true });
  assert.equal(FLOOR.fcp, 16);
  assert.equal(
    verdict(
      "fcp",
      base,
      base.map((b) => b + 15),
    ).moved,
    false,
  );
});

test("one 400 ms outlier among even pairs is noise", () => {
  const base = [300, 310, 305, 320, 298, 302, 315, 307, 311];
  const head = [302, 306, 309, 318, 700, 300, 317, 305, 312];
  const v = verdict("fcp", base, head);
  assert.equal(v.delta, 1);
  assert.equal(v.higher, 5);
  assert.equal(v.lower, 4);
  assert.equal(v.moved, false);
});

test("8 of 9 pairs is moved, 7 of 9 is not", () => {
  const base = Array(9).fill(300);
  assert.equal(verdict("fcp", base, [340, 340, 340, 340, 340, 340, 340, 340, 290]).moved, true);
  assert.equal(verdict("fcp", base, [340, 340, 340, 340, 340, 340, 340, 290, 290]).moved, false);
});

test("CLS that shifted nothing on both sides is all ties; a 0.01 shift on HEAD is moved", () => {
  const zero = Array(9).fill(0);
  const still = verdict(
    "cls",
    zero,
    zero.map(() => 1e-17),
  );
  assert.deepEqual(still, { base: 0, head: 1e-17, delta: 1e-17, higher: 0, lower: 0, p: 1, moved: false });
  const shifted = verdict("cls", zero, Array(9).fill(0.01));
  assert.equal(shifted.moved, true);
  assert.equal(shifted.delta, 0.01);
});

test("a faster HEAD is moved too, with a negative change", () => {
  const base = Array(9).fill(400);
  const v = verdict("fcp", base, Array(9).fill(350));
  assert.equal(v.delta, -50);
  assert.equal(v.lower, 9);
  assert.equal(v.moved, true);
});

test("unpaired loads are refused", () => {
  assert.throws(() => verdict("fcp", [1, 2], [1]), /2 base loads against 1 HEAD loads/);
});

// PR 1899's first run, as read: the pushed-block control's FCP leaned -16 ms in
// 8 of 9 pairs, exactly the floor, while its CLS moved +0.026 in all 9.
const block = { fcp: [300, 300, 300, 300, 300, 300, 300, 300, 300], fcpHead: [284, 284, 284, 284, 284, 284, 284, 284, 310] };
const quick = verdict("ttfb", Array(9).fill(5), Array(9).fill(5));

test("a planted control judges only its own metric", () => {
  const fcp = verdict("fcp", block.fcp, block.fcpHead);
  assert.equal(fcp.delta, -16);
  assert.equal(fcp.moved, true);
  const shifted = verdict("cls", Array(9).fill(0), Array(9).fill(0.026));
  const still = verdict("cls", Array(9).fill(0), Array(9).fill(0));
  assert.deepEqual(controlMisses(["cls"], { fcp, cls: shifted, ttfb: quick }), []);
  assert.deepEqual(controlMisses(["cls"], { fcp, cls: still, ttfb: quick }), ["cls"], "a planted shift that never moved CLS must read blind");
});

test("the unplanted control judges both metrics", () => {
  const fcp = verdict("fcp", block.fcp, block.fcpHead);
  const flat = verdict("fcp", block.fcp, block.fcp);
  const still = verdict("cls", Array(9).fill(0), Array(9).fill(0));
  const shifted = verdict("cls", Array(9).fill(0), Array(9).fill(0.026));
  assert.deepEqual(controlMisses(null, { fcp: flat, cls: still, ttfb: quick }), []);
  assert.deepEqual(controlMisses(null, { fcp, cls: still, ttfb: quick }), ["fcp"], "an unplanted FCP move must read blind");
  assert.deepEqual(controlMisses(null, { fcp: flat, cls: shifted, ttfb: quick }), ["cls"]);
});

// The shape of CI run 46745137994 (2026-12-01): a 60 ms hold read +62 ms with 2
// of 9 pairs the other way. The log keeps the median only, so the pairs are made up.
const held = verdict("ttfb", Array(9).fill(10), Array(9).fill(72));
const heldNoisy = verdict("ttfb", [10, 10, 10, 10, 10, 10, 10, 90, 90], Array(9).fill(72));
/** Serves `readings` in order and throws past the end, so an extra read fails the test. */
const replay = (readings: (typeof held)[]) => {
  const left = [...readings];
  return async () => {
    const next = left.shift();
    if (!next) throw new Error("read more often than expected");
    return next;
  };
};
const missedTtfb = (v: typeof held) => (v.moved ? [] : (["ttfb"] as const).slice());

test("a planted control that misses once is read again, and the second reading decides", async () => {
  assert.equal(heldNoisy.delta, 62);
  assert.equal(heldNoisy.moved, false);
  assert.deepEqual(await readControl(["ttfb"], replay([heldNoisy, held]), missedTtfb), { readings: [heldNoisy, held], misses: [] });
  const twice = await readControl(["ttfb"], replay([heldNoisy, heldNoisy]), missedTtfb);
  assert.deepEqual(twice.misses, ["ttfb"], "a control that misses both readings must read blind");
});

test("a control that sees its plant, and the unplanted control, are read once", async () => {
  assert.deepEqual(await readControl(["ttfb"], replay([held]), missedTtfb), { readings: [held], misses: [] });
  const moved = (v: typeof held) => (v.moved ? (["ttfb"] as const).slice() : []);
  const floor = await readControl(null, replay([held, heldNoisy]), moved);
  assert.deepEqual(floor.misses, ["ttfb"], "a noise floor that moved must not be read again");
  assert.equal(floor.readings.length, 1);
});

test("the placebo slice spreads its pages and turns with the commit", () => {
  const pages = ["/a", "/b", "/c", "/d", "/e", "/f", "/g"];
  assert.deepEqual(placeboSlice(pages, 3, "00000000ff"), ["/a", "/c", "/e"]);
  assert.deepEqual(placeboSlice(pages, 3, "00000005ff"), ["/f", "/a", "/c"]);
  assert.deepEqual(placeboSlice(pages, 0, "00000005ff"), []);
  assert.deepEqual(placeboSlice(pages.slice(0, 2), 3, "00000005ff"), ["/a", "/b"]);
});

// Two CI runs on PR 1906, on identical bytes. The first, with no plant:
// /reading leaned +20 ms in 8 of 9 pairs (p 0.039), the other two read even.
// The second, with every document held 60 ms in the Worker: all three leaned
// later, and only one page cleared the test alone.
const even = { base: [260, 270, 250, 280, 265, 255, 275, 262, 268], head: [262, 266, 254, 276, 270, 250, 280, 258, 268] };
const leaning = { base: Array(9).fill(220), head: [240, 240, 240, 240, 240, 240, 240, 240, 210] };
const delayed = { base: Array(9).fill(300), head: [328, 328, 328, 328, 328, 328, 328, 290, 290] };

test("one placebo page moving alone is noise, and sets the band", () => {
  assert.equal(verdict("fcp", leaning.base, leaning.head).moved, true);
  const r = placeboRead("fcp", [even, leaning, even]);
  assert.equal(r.pooled.moved, false, "a lone lean must not move the pool");
  assert.equal(r.band, 20);
  assert.equal(placeboRead("fcp", [even, even, even]).band, 0);
});

test("a delay that leans every page moves the pool, though 2 of 3 pages miss alone", () => {
  assert.equal(verdict("fcp", delayed.base, delayed.head).moved, false, "7 of 9 is not moved alone");
  const r = placeboRead("fcp", [delayed, leaning, delayed]);
  assert.equal(r.pooled.moved, true, "a shared lean must move the pool");
  assert.equal(r.pooled.higher, 22);
  assert.equal(r.pooled.lower, 5);
  assert.equal(r.pooled.delta, 28);
  assert.equal(r.band, 0);
});

// Document TTFB on PR 1916's flat CI run (6d909e61), base/HEAD in pair order:
// the 3 placebo pages, /cache, /agent-ready and /radar, 9 pairs each.
const flatTtfb = [
  "9.8/9.7 11.0/10.6 11.3/11.8 11.3/17.2 12.7/9.8 13.5/9.6 8.0/10.1 12.1/11.7 12.4/11.5",
  "21.9/22.4 20.1/16.7 14.9/16.1 18.5/21.0 16.6/19.7 15.2/19.3 16.2/15.1 17.1/16.7 17.8/16.9",
  "10.2/9.6 11.2/9.9 9.4/9.3 10.5/8.7 12.9/8.8 18.0/15.7 13.4/14.7 10.9/8.5 10.7/14.6",
].map((page) => {
  const pairs = page.split(" ").map((pair) => pair.split("/").map(Number));
  return { base: pairs.map(([b]) => b), head: pairs.map(([, h]) => h) };
});

test("TTFB on identical documents reads flat pooled", () => {
  const r = placeboRead("ttfb", flatTtfb);
  assert.equal(r.pooled.higher, 10);
  assert.equal(r.pooled.lower, 17);
  assert.equal(r.pooled.moved, false);
  assert.equal(r.band, 0);
});

// The same run's 135 flat pairs, resampled: no page of 9 that cleared the sign
// test had a median past 4.1 ms. A lean that size is the runner, not the Worker.
test("TTFB 4 ms later in all 27 pairs clears the sign test and stays under the floor", () => {
  const base = Array(9).fill(13);
  const lean = { base, head: base.map((b) => b + 4) };
  const r = placeboRead("ttfb", [lean, lean, lean]);
  assert.ok(r.pooled.p < P_MAX);
  assert.equal(r.pooled.moved, false, "a lean inside the runner's noise must not flag");
  assert.equal(FLOOR.ttfb, 5);
});

// PR 1916's planted CI run (4af16561): every document waited 60 ms in the
// Worker. The placebo pages /finger, /dict and /encode read TTFB 11, 7 and 8 ms
// on base and 70, 67 and 68 ms on HEAD, 9 of 9 pairs later each.
test("a 60 ms Worker wait moves pooled TTFB on identical documents", () => {
  const page = (base: number, head: number) => ({ base: Array(9).fill(base), head: Array(9).fill(head) });
  const r = placeboRead("ttfb", [page(11, 70), page(7, 67), page(8, 68)]);
  assert.equal(r.pooled.higher, 27);
  assert.equal(r.pooled.delta, 60);
  assert.equal(r.pooled.moved, true, "a Worker delay must move the pooled TTFB");
});

test("the element that shifted in the most loads names a side's layout shift", () => {
  const taskbar = 'div#axp-taskbar "start"';
  const lede = 'p "I build things"';
  assert.deepEqual(commonestShifter([taskbar, lede, taskbar, "", taskbar]), { label: taskbar, loads: 3 });
  // A tie goes to the element seen first, so the line doesn't flip between runs of the same loads.
  assert.deepEqual(commonestShifter([lede, taskbar, taskbar, lede]), { label: lede, loads: 2 });
  // Loads with no shift name nothing, and a side where no load shifted has no shifter.
  assert.equal(commonestShifter(["", "", ""]), null);
  assert.equal(commonestShifter([]), null);
});
