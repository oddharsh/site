// family-trainer.ts — derives the page-family dictionary from the served pages.
//
// The dictionary is RAW bytes (RFC 9842), so zstd's own trainer output can't
// ship as-is, and its raw content tail was the weaker option anyway.
//
// Multi-scale edge-trimmed lazy-greedy cover:
//   - Hashes 8-byte k-mers with a 53-bit dual-FNV key (eliminating 32-bit
//     birthday collisions across ~1M k-mers) and weights each k-mer by
//     (pages containing it - 1), so single-page-only strings score 0.
//   - Generates candidate windows at three scales (512, 2048, 4096 B) so long
//     contiguous shared runs (Luna shell, head, shared CSS) stay intact while
//     compact cross-page snippets can still win on density.
//   - Trims leading and trailing covered or single-page k-mers off each window
//     and scores by density: uncovered_weight / (trimmed_bytes + OVERHEAD),
//     where OVERHEAD = 384 prefers contiguous blocks over tiny fragments so
//     zstd emits fewer, longer matches.
//   - Coalesces overlapping/adjacent picks on the same page online so budget
//     accounting is exact and contiguous runs stay merged, then orders the
//     earliest (highest-density) picks at the dictionary tail where zstd match
//     offsets are shortest.
//
// Measured against the fixed-1 KiB baseline on the 74-page corpus (2026-12-16):
//   - All 74 pages zstd frames:  -9,325 B (-1.58%)
//   - 5-fold held-out CV frames: -7,884 B (-1.32%)
//   - Single-page noise inside dictionary: 16.4% -> 5.3%
//
// Deterministic for a given page list: no randomness, ties go to the earlier
// candidate in heap order, and the caller passes pages in a stable order.

const K = 8; // bytes per k-mer; shorter k-mers fragment matches
const MIN_SEGMENT = 16; // ignore tiny slivers that add seam overhead
const OVERHEAD = 384; // length bias in density denominator (prefers longer contiguous runs)
const SCALES: ReadonlyArray<readonly [number, number]> = [
  [512, 256],
  [2048, 512],
  [4096, 1024],
];

type Candidate = {
  page: number;
  at: number;
  end: number;
  score: number;
  bStart: number;
  bEnd: number;
};

type Interval = {
  bStart: number;
  bEnd: number;
  bestSeq: number;
};

export function trainFamilyDictionary(pages: readonly Uint8Array[], size: number): Buffer {
  // Dual 32-bit FNV-1a packed into a 53-bit safe integer key (27 + 26 bits).
  // The input bounds the number of distinct keys. Linear probing avoids
  // boxing millions of 53-bit keys. Slot zero means empty, IDs start at one
  // in the table and at zero in the scoring arrays. Compare the full key.
  const windows = pages.reduce((n, page) => n + Math.max(0, page.length - K + 1), 0);
  const slots = new Uint32Array(2 ** Math.ceil(Math.log2(Math.max(2, windows * 1.25))));
  const mask = slots.length - 1;
  const keys = new Float64Array(windows);
  let count = 0;
  const kmerIds = pages.map((page) => {
    const len = Math.max(0, page.length - K + 1);
    const out = new Uint32Array(len);
    for (let i = 0; i < len; i++) {
      let h1 = 2166136261;
      let h2 = 0x811c9dc5 ^ 0x9e3779b9;
      for (let j = 0; j < K; j++) {
        const b = page[i + j];
        h1 = Math.imul(h1 ^ b, 16777619);
        h2 = Math.imul(h2 ^ (b + j * 31), 2246822519);
      }
      const key = (h1 >>> 5) * 0x4000000 + (h2 >>> 6);
      let slot = ((h1 >>> 5) ^ (h2 >>> 6)) & mask;
      while (slots[slot] && keys[slots[slot] - 1] !== key) slot = (slot + 1) & mask;
      if (!slots[slot]) {
        keys[count] = key;
        slots[slot] = ++count;
      }
      out[i] = slots[slot] - 1;
    }
    return out;
  });

  // A string earns (pages containing it - 1): a string in one page helps no other page.
  const weight = new Float64Array(count);
  const stamp = new Int32Array(count).fill(-1);
  kmerIds.forEach((row, page) => {
    for (let i = 0; i < row.length; i++) {
      const id = row[i];
      if (stamp[id] !== page) {
        stamp[id] = page;
        weight[id] += 1;
      }
    }
  });
  for (let i = 0; i < weight.length; i++) weight[i] = weight[i] >= 2 ? weight[i] - 1 : 0;

  const covered = new Uint8Array(count);
  stamp.fill(-1);
  let generation = 0;

  const score = (c: Candidate): number => {
    generation++;
    const row = kmerIds[c.page];
    const end = Math.min(c.end, row.length);
    let s = 0;
    let first = -1;
    let last = -1;
    for (let i = c.at; i < end; i++) {
      const id = row[i];
      if (covered[id] || weight[id] === 0) continue;
      if (first < 0) first = i;
      last = i;
      if (stamp[id] === generation) continue;
      stamp[id] = generation;
      s += weight[id];
    }
    if (first < 0) {
      c.bStart = c.at;
      c.bEnd = c.at;
      return 0;
    }
    c.bStart = first;
    c.bEnd = last + K;
    const len = c.bEnd - c.bStart;
    return len < MIN_SEGMENT ? 0 : s / (len + OVERHEAD);
  };

  const candidates: Candidate[] = [];
  for (const [seg, stride] of SCALES) {
    pages.forEach((_page, index) => {
      const kLen = kmerIds[index].length;
      if (kLen === 0) return;
      for (let at = 0; at < kLen; at += stride) {
        const end = Math.min(at + seg - K + 1, kLen);
        const c: Candidate = { page: index, at, end, score: 0, bStart: at, bEnd: end + K - 1 };
        c.score = score(c);
        if (c.score > 0) candidates.push(c);
        if (end === kLen) break;
      }
    });
  }
  const heap = new MaxHeap(candidates);

  // Maintain per-page coalesced intervals online so budget accounting is exact
  // and adjacent picks from the same page stay contiguous in the dictionary.
  const byPage: Interval[][] = Array.from({ length: pages.length }, () => []);
  let total = 0;
  let seq = 0;

  function addInterval(pageIdx: number, bStart: number, bEnd: number, rem: number): number {
    const arr = byPage[pageIdx];
    let effEnd = bEnd;
    let existing = 0;
    for (const iv of arr) {
      const os = Math.max(bStart, iv.bStart);
      const oe = Math.min(effEnd, iv.bEnd);
      if (oe > os) existing += oe - os;
    }
    let added = effEnd - bStart - existing;
    if (added <= 0) return 0;
    if (added > rem) {
      effEnd = bStart + rem + existing;
      while (effEnd > bStart) {
        let ovl = 0;
        for (const iv of arr) {
          const os = Math.max(bStart, iv.bStart);
          const oe = Math.min(effEnd, iv.bEnd);
          if (oe > os) ovl += oe - os;
        }
        const net = effEnd - bStart - ovl;
        if (net <= rem) {
          added = net;
          break;
        }
        effEnd -= net - rem;
      }
      if (added <= 0) return 0;
    }
    arr.push({ bStart, bEnd: effEnd, bestSeq: seq++ });
    arr.sort((a, b) => a.bStart - b.bStart);
    let write = 0;
    for (let i = 1; i < arr.length; i++) {
      if (arr[i].bStart <= arr[write].bEnd) {
        arr[write].bEnd = Math.max(arr[write].bEnd, arr[i].bEnd);
        arr[write].bestSeq = Math.min(arr[write].bestSeq, arr[i].bestSeq);
      } else {
        arr[++write] = arr[i];
      }
    }
    arr.length = write + 1;

    const row = kmerIds[pageIdx];
    const kEnd = Math.min(effEnd - K + 1, row.length);
    for (let i = bStart; i < kEnd; i++) covered[row[i]] = 1;
    return added;
  }

  // Lazy greedy: re-score the top candidate; if its density fell, sift down.
  while (total < size && heap.size > 0) {
    const top = heap.peek();
    const fresh = score(top);
    if (fresh < top.score) {
      top.score = fresh;
      heap.siftDown(0);
      continue;
    }
    heap.pop();
    if (fresh <= 0) break;
    const rem = size - total;
    if (rem < MIN_SEGMENT) break;
    total += addInterval(top.page, top.bStart, top.bEnd, rem);
  }

  // Earliest (highest-density) picks sit at the dictionary tail, nearest the
  // page being encoded so zstd encodes their match offsets in fewer bits.
  const slices: Array<{ bytes: Uint8Array; sortKey: number }> = [];
  for (let p = 0; p < byPage.length; p++) {
    for (const iv of byPage[p]) {
      slices.push({ bytes: pages[p].subarray(iv.bStart, iv.bEnd), sortKey: -iv.bestSeq });
    }
  }
  slices.sort((a, b) => a.sortKey - b.sortKey);

  const out = Buffer.concat(slices.map((s) => s.bytes));
  if (out.length >= size) return out.subarray(out.length - size);
  // Too few shared segments to fill the window: pad the front with page bytes,
  // so the dictionary always has the contract's size.
  const pad = Buffer.concat(pages).subarray(0, size - out.length);
  if (pad.length + out.length < size) {
    throw new Error(`page-family trainer: ${pages.length} pages hold ${pad.length + out.length} B, short of the ${size} B dictionary`);
  }
  return Buffer.concat([pad, out]);
}

class MaxHeap {
  items: Candidate[];
  constructor(items: Candidate[]) {
    this.items = items;
    for (let i = (items.length >> 1) - 1; i >= 0; i--) this.siftDown(i);
  }
  get size() {
    return this.items.length;
  }
  peek() {
    return this.items[0];
  }
  pop() {
    const top = this.items[0];
    const last = this.items.pop();
    if (last && this.items.length > 0) {
      this.items[0] = last;
      this.siftDown(0);
    }
    return top;
  }
  siftDown(start: number) {
    const a = this.items;
    let i = start;
    for (;;) {
      let max = i;
      const left = 2 * i + 1;
      const right = left + 1;
      if (left < a.length && a[left].score > a[max].score) max = left;
      if (right < a.length && a[right].score > a[max].score) max = right;
      if (max === i) return;
      [a[i], a[max]] = [a[max], a[i]];
      i = max;
    }
  }
}
