// paint-diff.ts: the verdict half of tools/paint-diff.ts. Given paired loads of
// one page from the base and from HEAD, did first contentful paint or layout
// shift move, or is the difference the runner's noise?
//
// Loads come in pairs, base and HEAD back to back, so a pair shares whatever
// the machine was doing at that moment. The verdict is a sign test on the
// pairs: under no change, HEAD reads higher in a pair as often as lower, so 9
// of 9 pairs on one side happens 2 times in 512. A sign test makes no
// assumption about the shape of the noise, which on a shared runner has a long
// right tail (a GC or a neighbour's job lands on one load, not its pair).
// A difference that clears the test but is smaller than FLOOR is reported and
// not flagged, since a PR comment that flags 3 ms teaches people to skip it.

export type Metric = "fcp" | "cls";

/** The smallest median paired delta that gets flagged: one frame at 60 Hz, and half of browser:check's shift limit. */
export const FLOOR: Record<Metric, number> = { fcp: 16, cls: 0.005 };

/** The two-sided sign-test p-value a delta must beat to be flagged. */
export const P_MAX = 0.05;

export type Verdict = {
  base: number;
  head: number;
  /** Median of head minus base over the pairs. */
  delta: number;
  /** Pairs where HEAD read higher, lower, and the same. */
  higher: number;
  lower: number;
  p: number;
  moved: boolean;
};

export function median(values: readonly number[]): number {
  if (values.length === 0) throw new Error("median of nothing");
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/** Exact two-sided sign test: the chance of a split at least this lopsided when each side is a coin flip. Ties are dropped. */
export function signTest(higher: number, lower: number): number {
  const n = higher + lower;
  if (n === 0) return 1;
  const k = Math.min(higher, lower);
  let tail = 0;
  let choose = 1;
  for (let i = 0; i <= k; i++) {
    if (i > 0) choose = (choose * (n - i + 1)) / i;
    tail += choose;
  }
  return Math.min(1, (2 * tail) / 2 ** n);
}

export function verdict(metric: Metric, base: readonly number[], head: readonly number[]): Verdict {
  if (base.length !== head.length) throw new Error(`${metric}: ${base.length} base loads against ${head.length} HEAD loads`);
  const deltas = head.map((h, i) => h - base[i]);
  // CLS is summed from floats, so two loads that shifted nothing can differ in
  // the 17th digit. Anything under a thousandth of the floor is a tie.
  const tie = FLOOR[metric] / 1000;
  const higher = deltas.filter((d) => d > tie).length;
  const lower = deltas.filter((d) => d < -tie).length;
  const delta = median(deltas);
  const p = signTest(higher, lower);
  return { base: median(base), head: median(head), delta, higher, lower, p, moved: p < P_MAX && Math.abs(delta) >= FLOOR[metric] };
}

/**
 * `count` of `pages` spread evenly over the list, from an offset `commit`
 * picks, so each push reads a different few. In a PR's CI HEAD is the merge
 * commit, which moves on every push (browser:check's --sample turns the same way).
 */
export function placeboSlice(pages: readonly string[], count: number, commit: string): string[] {
  if (count >= pages.length) return [...pages];
  const start = parseInt(commit.slice(0, 8), 16) % pages.length;
  const step = pages.length / count;
  return Array.from({ length: count }, (_, i) => pages[(start + Math.floor(i * step)) % pages.length]);
}

/**
 * The metrics one control misses on, or none. With nothing planted, a metric
 * that moved is a miss: that reading owns the noise floor. With a plant, its
 * metric must move, and the other is reported but not judged. PR 1899's first
 * run read the pushed-block control at FCP -16 ms in 8 of 9 pairs, exactly
 * FLOOR.fcp, for a block inserted 300 ms after load. That is noise the
 * unplanted control already samples, and calling it blind cost a rerun.
 */
export function controlMisses(must: Metric | null, r: Record<Metric, Verdict>): Metric[] {
  if (must === null) return (["fcp", "cls"] as const).filter((metric) => r[metric].moved);
  return r[must].moved ? [] : [must];
}

export type PlaceboRead = {
  /** Every placebo page moved, the same way: the documents are identical, so the serving path moved. */
  together: boolean;
  /** Otherwise, the largest change a placebo page flagged alone: a changed page that moved no more than this is within this run's noise. */
  band: number;
};

/**
 * What the placebo pages say about one metric. A Worker or header regression
 * slows every document, so only a move shared by all of them is flagged. One
 * page moving alone is noise: the sign test passes 8 of 9 pairs about 1 time
 * in 26, and PR 1906's first CI run flagged /reading at +20 ms FCP, p 0.039,
 * on identical bytes and a diff that touched only tools/.
 */
export function placeboRead(metric: Metric, pages: readonly Record<Metric, Verdict>[]): PlaceboRead {
  const moved = pages.filter((p) => p[metric].moved);
  const sign = Math.sign(pages[0]?.[metric].delta ?? 0);
  const together = pages.length >= 2 && moved.length === pages.length && moved.every((p) => Math.sign(p[metric].delta) === sign);
  const band = together ? 0 : Math.max(0, ...moved.map((p) => Math.abs(p[metric].delta)));
  return { together, band };
}
