// node docs/experiments/codec-summary.ts run.jsonl [run2.jsonl ...]
// Median paired DCB minus DCZ. Resample complete pairs within page and order.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
const sort = (a: number[]) => a.sort((x, y) => x - y);
function median(a: number[]) {
  assert(a.length && a.every(Number.isFinite));
  sort(a);
  return (a[(a.length - 1) >> 1] + a[a.length >> 1]) / 2;
}
const fmt = (v: number) => v.toFixed(3);
let state = 46;
function interval(groups: number[][]) {
  const m = median(groups.flat());
  const bootstrap = sort(
    Array.from({ length: 2000 }, () => {
      const out = [];
      for (const values of groups)
        for (let i = 0; i < values.length; i++) {
          state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
          out.push(values[Math.floor((state * values.length) / 4294967296)]);
        }
      return median(out);
    }),
  );
  return fmt(m) + " [" + fmt(bootstrap[49]) + ", " + fmt(bootstrap[1949]) + "]";
}
for (const file of process.argv.slice(2)) {
  const [meta, ...rows] = readFileSync(file, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  const data = rows.filter((r) => r.codec);
  const pages = [...new Set(data.map((r) => r.path))].sort((a, b) => a.localeCompare(b));
  assert.equal(pages.length, meta.mode === "fetch" ? 5 : 2);
  assert.equal(data.length, 2 * meta.n * pages.length * meta.cpurates.length * meta.rates.length);
  const probes = meta.cpurates.map((cpu: number) => median(rows.filter((r) => r.cpu === cpu && r.probe).flatMap((r) => r.probe.times.slice(1))));
  const late = sort(data.filter((r) => r.speed).map((r) => r.paced - (0.008 * r.encoded) / r.speed));
  state = 46;
  console.log(
    meta.mode,
    meta.placebo ? "DCZ control" : "DCB vs DCZ",
    meta.seed,
    "CPU probe ms",
    probes.map(fmt),
    "pacing error p50/p95 ms",
    fmt(median(late)),
    fmt(late[Math.floor(late.length * 0.95)]),
  );
  console.log("CPU | Mbps | body ms [95%] | wire ms | total ms | " + (meta.mode === "nav" ? "FCP ms [95%] | " : "") + pages.join(" | "));
  for (const cpu of meta.cpurates)
    for (const speed of meta.rates) {
      const cell = data.filter((r) => r.cpu === cpu && r.speed === speed);
      const pairs = pages.map((path) => {
        const page = cell.filter((r) => r.path === path);
        return Array.from({ length: meta.n }, (_, i) => {
          const pair = page.filter((r) => r.pair === i);
          assert.equal(pair.length, 2);
          const b = pair.find((r) => (r.arm ?? r.codec) === "dcb"),
            z = pair.find((r) => (r.arm ?? r.codec) === "dcz");
          assert.equal(b?.codec, meta.placebo ? "dcz" : "dcb");
          assert.equal(z?.codec, "dcz");
          assert(b && z && b.first !== z.first && b.decoded === z.decoded && (meta.placebo ? b.encoded === z.encoded : b.encoded < z.encoded));
          return { b, z };
        });
      });
      const diff = (metric: string) => {
        return pairs.flatMap((page) =>
          [true, false].map((first) => {
            const a = page
              .filter((p) => p.b.first === first)
              .map(({ b, z }) => {
                assert(Number.isFinite(b[metric]) && Number.isFinite(z[metric]));
                return b[metric] - z[metric];
              });
            assert.equal(a.length, meta.n / 2);
            return a;
          }),
        );
      };
      console.log(
        [
          cpu,
          speed || "open",
          interval(diff("body")),
          fmt(median(diff("wire").flat())),
          fmt(median(diff("total").flat())),
          ...(meta.mode === "nav" ? [interval(diff("paint"))] : []),
          ...pairs.map((page) => fmt(median(page.map(({ b, z }) => b.body - z.body)))),
        ].join(" | "),
      );
    }
}
