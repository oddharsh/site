// ── parity:diff counts the pixels that changed ──────────────────────────────
// parity:diff calls 2 pages the same when their screenshots differ in 0 pixels
// (tools/lib/parity-diff.ts). These pin the count: a changed channel counts its
// pixel once, alpha never counts, and a size change is reported as one rather
// than as a count.
import { assert, test } from "./contract-shared.ts";
import { changedPixels, median } from "../lib/parity-diff.ts";

const raster = (width: number, height: number, fill: number[]) => ({
  width,
  height,
  data: Uint8Array.from({ length: width * height * 4 }, (_, i) => fill[i % 4]),
});

test("2 identical screenshots differ in 0 pixels", () => {
  assert.deepEqual(changedPixels(raster(3, 2, [10, 20, 30, 255]), raster(3, 2, [10, 20, 30, 255])), { changed: 0 });
});

test("a pixel with 1 or 3 changed channels counts once", () => {
  const b = raster(3, 2, [10, 20, 30, 255]);
  b.data[0] = 11;
  b.data[4 * 5 + 0] = 0;
  b.data[4 * 5 + 1] = 0;
  b.data[4 * 5 + 2] = 0;
  assert.deepEqual(changedPixels(raster(3, 2, [10, 20, 30, 255]), b), { changed: 2 });
});

test("a change in alpha alone counts no pixel", () => {
  assert.deepEqual(changedPixels(raster(2, 2, [10, 20, 30, 255]), raster(2, 2, [10, 20, 30, 0])), { changed: 0 });
});

test("a screenshot that changed size is reported as resized", () => {
  assert.deepEqual(changedPixels(raster(3, 2, [0, 0, 0, 255]), raster(3, 3, [0, 0, 0, 255])), { resized: "3x2 -> 3x3" });
});

test("a raster whose bytes don't match its size throws", () => {
  assert.throws(() => changedPixels({ width: 2, height: 2, data: new Uint8Array(15) }, raster(2, 2, [0, 0, 0, 255])), /holds 15 bytes, not 16/);
});

test("the median of an odd, an even and an empty list", () => {
  assert.equal(median([5, 1, 3]), 3);
  assert.equal(median([4, 1, 3, 2]), 2.5);
  assert.equal(median([]), Number.NaN);
});
