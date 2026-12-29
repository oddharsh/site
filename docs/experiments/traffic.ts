// bun docs/experiments/traffic.ts after build. Only aggregate counts leave memory.
import assert from "node:assert/strict";
import { existsSync, statSync } from "node:fs";
import { join } from "node:path";
import { analyticsRows } from "../../tools/lib/cf.ts";
import { classifyRequest, parseLogRow, rowsQuery, normalizePath, readTree, pageFile } from "../../tools/lib/user-bytes.ts";
import { pageDeltaPaths, deltaVariant } from "../../src/worker/lib/dictionary-names.ts";

const root = ".build/public";
const query = rowsQuery(7).replace("SELECT ", "SELECT timestamp AS observed, attributes['$workers.event.request.headers.sec-purpose'] AS purpose, ");
assert(query.includes("sec-purpose"));
const rows = await analyticsRows(query);
assert(rows.length < 100000);
const tree = readTree(root, []);
const family = tree.family;
assert(family);
const minuteOf = (observed: unknown) => {
  assert.match(String(observed), /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/);
  return String(observed).slice(0, 16);
};
const minutes = new Map<string, number>();
function report(skip: Set<string>) {
  const weights = new Map<string, number>();
  let speculative = 0,
    sampled = 0,
    landing = 0,
    internal = 0,
    held = 0,
    matched = 0,
    homeLinks = 0;
  const home = new Map<string, number>();
  for (const row of rows) {
    const r = parseLogRow(row),
      v = classifyRequest(r, "strict");
    if (v.kind !== "person" || !v.chromium) continue;
    if (String(row.purpose ?? "").includes("prefetch")) {
      speculative += r.si;
      continue;
    }
    const minute = minuteOf(row.observed);
    if (skip.has(minute)) continue;
    const path = normalizePath(r.path);
    const safe = /^\/[a-zA-Z0-9_/-]*$/.test(path);
    if (r.site !== "same-origin") {
      if (!v.tag) landing += r.si;
      continue;
    }
    if (safe && r.ref === "https://aadhar.sh/" && pageFile(root, path)) {
      if (!skip.size) minutes.set(minute, (minutes.get(minute) ?? 0) + r.si);
      homeLinks += r.si;
      home.set(path, (home.get(path) ?? 0) + r.si);
    }
    if (v.tag) {
      held += r.si;
      continue;
    }
    sampled++;
    internal += r.si;
    if (safe) weights.set(path, (weights.get(path) ?? 0) + r.si);
  }
  const { pages } = readTree(root, weights.keys());
  let dcz = 0,
    best = 0;
  for (const [path, weight] of weights) {
    const page = pages.get(path),
      source = pageFile(root, path);
    if (!page || !source) continue;
    matched += weight;
    const z = page.deltas.get(family.tag) ?? page.brBytes;
    let b = z;
    for (const delta of pageDeltaPaths(source.rel, family.tag)) {
      const file = join(root, deltaVariant(delta, "dcb"));
      if (existsSync(file)) b = Math.min(b, statSync(file).size);
    }
    dcz += (page.brBytes - z) * weight;
    best += (page.brBytes - b) * weight;
  }

  console.log({
    omittedMinutes: skip.size,
    speculative,
    sampled,
    landing,
    internal,
    held,
    matched,
    homeLinks,
    garage: home.get("/garage") ?? 0,
    minutes: minutes.size - skip.size,
    busiest: [...minutes]
      .filter(([minute]) => !skip.has(minute))
      .map(([, count]) => count)
      .sort((a, b) => b - a)
      .slice(0, 5),
    fromHome: [...home]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .filter(([, count]) => count >= 3)
      .slice(0, 8),
  });
  if (!internal) return;
  for (const [coding, bytes] of Object.entries({ dcz, best })) {
    const savings = bytes / internal;
    console.log({
      coding,
      savings,
      repayment: family.brBytes / savings,
      perfect: family.brBytes / (family.brBytes + savings),
      half: family.brBytes / (family.brBytes + savings / 2),
    });
  }
}
report(new Set());
const bursts = new Set([...minutes].filter(([, count]) => count >= 20).map(([minute]) => minute));
if (bursts.size) report(bursts);
