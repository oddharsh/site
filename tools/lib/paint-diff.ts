// paint-diff.ts: the verdict half of tools/paint-diff.ts. Given paired loads of
// one page from the base and from HEAD, did first contentful paint, layout
// shift or time to first byte move, or is the difference the runner's noise?
//
// Loads come in pairs, base and HEAD back to back, so a pair shares whatever
// the machine was doing at that moment. The verdict is a sign test on the
// pairs: under no change, HEAD reads higher in a pair as often as lower, so 9
// of 9 pairs on one side happens 2 times in 512. A sign test makes no
// assumption about the shape of the noise, which on a shared runner has a long
// right tail (a GC or a neighbour's job lands on one load, not its pair).
// A difference that clears the test but is smaller than FLOOR is reported and
// not flagged, since a PR comment that flags 3 ms teaches people to skip it.

export const METRICS = ["fcp", "cls", "ttfb"] as const;
export type Metric = (typeof METRICS)[number];

/**
 * The smallest median paired delta that gets flagged: one frame at 60 Hz, half
 * of browser:check's shift limit, and 5 ms of TTFB. PR 1916's flat CI run
 * (6d909e61, 2026-11-28) read 135 pairs of Worker document time, 8 to 22 ms,
 * with paired deltas between -5.1 and +4.5 ms 90% of the time. Resampled
 * 200,000 times, no page of 9 pairs that cleared the sign test had a median
 * past 4.1 ms, and no pool of 27 past 2.6 ms.
 */
export const FLOOR: Record<Metric, number> = { fcp: 16, cls: 0.005, ttfb: 5 };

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
 * metrics must move, and the rest are reported but not judged. PR 1899's first
 * run read the pushed-block control at FCP -16 ms in 8 of 9 pairs, exactly
 * FLOOR.fcp, for a block inserted 300 ms after load. That is noise the
 * unplanted control already samples, and calling it blind cost a rerun.
 */
export function controlMisses(must: readonly Metric[] | null, r: Record<Metric, Verdict>): Metric[] {
  if (must === null) return METRICS.filter((metric) => r[metric].moved);
  return must.filter((metric) => !r[metric].moved);
}

/**
 * One control's readings, and what the last of them missed. A planted control
 * that misses is read once more: on 2026-12-01 (run 46745137994) a 60 ms
 * document hold read +62 ms and still failed the sign test, which takes 8 of 9
 * pairs, so the job called a working instrument blind. A blind one misses the
 * second reading too. The unplanted control never gets a second reading, since
 * its one reading is the noise floor, and a reread would hide a floor that moved.
 * `missed` answers none for a page that could not be read, so that isn't reread.
 */
export async function readControl<R>(
  must: readonly Metric[] | null,
  read: () => Promise<R>,
  missed: (r: R) => Metric[],
): Promise<{ readings: R[]; misses: Metric[] }> {
  const first = await read();
  const misses = missed(first);
  if (must === null || misses.length === 0) return { readings: [first], misses };
  const second = await read();
  return { readings: [first, second], misses: missed(second) };
}

/** One page's paired loads of one metric, base and HEAD in pair order. */
export type Pairs = { base: readonly number[]; head: readonly number[] };

export type PlaceboRead = {
  /** The sign test over every placebo pair at once. Moved means the serving path moved: the documents are identical. */
  pooled: Verdict;
  /** When the pool held, the largest change one placebo page flagged alone: a changed page that moved no more is within this run's noise. */
  band: number;
};

/**
 * What the placebo pages say about one metric, pooled. A Worker or header
 * regression slows every document, so it leans every page's pairs the same
 * way, and pooling 3 pages gives the sign test 27 pairs to see it with. Per
 * page, 9 pairs can't: on PR 1906's CI a planted 60 ms document delay read
 * +16, +32 and +28 ms FCP, and only one page cleared p 0.05, while the first
 * run flagged /reading at +20 ms (p 0.039) on identical bytes and no delay.
 */
export function placeboRead(metric: Metric, pages: readonly Pairs[]): PlaceboRead {
  const pooled = verdict(
    metric,
    pages.flatMap((p) => p.base),
    pages.flatMap((p) => p.head),
  );
  if (pooled.moved) return { pooled, band: 0 };
  const alone = pages.map((p) => verdict(metric, p.base, p.head)).filter((v) => v.moved);
  return { pooled, band: Math.max(0, ...alone.map((v) => Math.abs(v.delta))) };
}

/** The element that shifted most in the most loads of one side, and in how many. Empty labels are loads with no shift. */
export type Shifter = { label: string; loads: number };

/**
 * Which element a side's layout shift came from. Each load names the element
 * that contributed most of its CLS; the commonest name wins, ties to the one
 * seen first. Null when no load shifted. Added 2026-12-18, when / read CLS
 * 0.026 then 0.017 on CI across PR 2285 and 0 on a Mac, and the sum alone
 * couldn't say which element moved on the runner's fonts.
 */
export function commonestShifter(labels: readonly string[]): Shifter | null {
  const counts = new Map<string, number>();
  for (const label of labels) if (label) counts.set(label, (counts.get(label) ?? 0) + 1);
  let best: Shifter | null = null;
  for (const [label, loads] of counts) if (!best || loads > best.loads) best = { label, loads };
  return best;
}
