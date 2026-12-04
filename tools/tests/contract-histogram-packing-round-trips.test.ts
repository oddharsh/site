// ── a packed histogram unpacks to the levels it was packed from ────────────
// When the wire form moved from absolute levels to modulo deltas, build.ts's
// private decoder stayed on absolute levels and wrote plausible but wrong
// fallback curves into /images/meta/*.json until 2026-09-01 (f4d40303). The
// property: for any 4 x 64 bins in 0..100, unpack(pack(h)) is h quantised to
// 64 levels, and packing that again gives the same string.
import { assert, test } from "./contract-shared.ts";
import { rng } from "../lib/sim-world.ts";
import type { Rng } from "../lib/sim-world.ts";
import { BINS, CHANNELS, HIST_LEVELS, packHistogram, unpackHistogram } from "../photos/build-histogram-index.ts";

// The lossy step, stated on its own: 0..100 to the nearest of 64 levels and back.
const quantised = (v: number) => Math.round((Math.round((v * (HIST_LEVELS - 1)) / 100) * 100) / (HIST_LEVELS - 1));

// Smooth runs, flat runs, jumps and both ends of the range, since the deltas
// wrap modulo 64 on a fall.
function channel(r: Rng) {
  const bins: number[] = [];
  let v = r.int(0, 100);
  for (let i = 0; i < BINS; i++) {
    const step = r.pick([0, 0, 1, -1, 3, -3, 40, -40, 100, -100]);
    v = Math.max(0, Math.min(100, v + step));
    bins.push(r.int(0, 9) === 0 ? r.int(0, 100) : v);
  }
  return bins;
}

test("unpack(pack(h)) is h at 64 levels, and repacking is stable", () => {
  const seed = 0xf4d40303;
  const r = rng(seed);
  for (let n = 0; n < 2000; n++) {
    const h = Object.fromEntries(CHANNELS.map((c) => [c, channel(r)]));
    const packed = packHistogram(h);
    assert.equal(packed?.length, CHANNELS.length * BINS, `seed ${seed}, case ${n}: pack refused a valid histogram`);
    const expected = Object.fromEntries(CHANNELS.map((c) => [c, h[c].map(quantised)]));
    assert.deepEqual(unpackHistogram(packed), expected, `seed ${seed}, case ${n}: unpack(pack(h)) is not h at 64 levels`);
    assert.equal(packHistogram(unpackHistogram(packed)), packed, `seed ${seed}, case ${n}: repacking moved the string`);
  }
});

test("a falling curve decodes as a fall", () => {
  // 100 then 0: the second bin's wire delta wraps to 1 (level 0 - 63 mod 64),
  // which an absolute-level reader decodes as 2.
  const h = Object.fromEntries(CHANNELS.map((c) => [c, Array.from({ length: BINS }, (_, i) => (i === 0 ? 100 : 0))]));
  assert.deepEqual(unpackHistogram(packHistogram(h))?.l.slice(0, 3), [100, 0, 0]);
});
