// parity-diff.ts: the arithmetic tools/parity-diff.ts reads its screenshots
// and timings with, kept apart from the browser so a test can pin it.

/** A decoded screenshot: RGBA, 4 bytes a pixel, rows top to bottom. */
export type Raster = { width: number; height: number; data: Uint8Array };

/** How 2 screenshots differ: a count of pixels, or a size change that makes the count meaningless. */
export type PixelDiff = { changed: number } | { resized: string };

/**
 * Pixels whose colour differs between `a` and `b`. Alpha is left out because a
 * page screenshot is opaque. One differing channel counts the pixel once.
 */
export function changedPixels(a: Raster, b: Raster): PixelDiff {
  if (a.width !== b.width || a.height !== b.height) return { resized: `${a.width}x${a.height} -> ${b.width}x${b.height}` };
  const length = a.width * a.height * 4;
  if (a.data.length !== length) throw new Error(`a raster of ${a.width}x${a.height} holds ${a.data.length} bytes, not ${length}`);
  if (b.data.length !== length) throw new Error(`a raster of ${b.width}x${b.height} holds ${b.data.length} bytes, not ${length}`);
  let changed = 0;
  for (let i = 0; i < length; i += 4) {
    if (a.data[i] !== b.data[i] || a.data[i + 1] !== b.data[i + 1] || a.data[i + 2] !== b.data[i + 2]) changed++;
  }
  return { changed };
}

/** The middle sample, or the mean of the 2 middle ones; NaN for no samples. */
export function median(samples: number[]): number {
  if (samples.length === 0) return Number.NaN;
  const sorted = samples.toSorted((x, y) => x - y);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}
