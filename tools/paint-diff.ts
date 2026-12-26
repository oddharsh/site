#!/usr/bin/env bun
// paint-diff.ts: `bun run paint:diff <base-checkout>`. What a PR does to first
// contentful paint, layout shift and time to first byte, page by page, against
// the merge base.
//
//   bun run paint:diff ../main                     # every page that serves different bytes
//   bun run paint:diff ../main --only /,/garage    # these pages, changed or not
//   bun run paint:diff ../main --runs 15 --out paint.md
//
// browser:check holds every page to an absolute line (shift under 0.01). This
// reads the change: a page that went from 0.000 to 0.008 passes that line and
// shows up here, and so does a page whose first paint got 40 ms later because
// a new stylesheet blocks it. perf-diff.yml posts it beside the wire-size diff,
// and like that diff it fails on nothing.
//
// Both checkouts boot their own Worker in bare workerd (lib/workerd-boot.ts,
// HEAD's boot code reading each checkout's own config and toolchain), and the pages read are the ones whose
// served document differs. An /a/ URL names its bytes, so a changed stylesheet
// or script changes every document that links it (lib/changed-pages.ts has the
// replay). Each page loads --runs times from each side, base and HEAD back to
// back, in a fresh context with a cold cache, at 390px under 4x CPU throttle
// and a 50 Mbps / 40 ms link. lib/paint-diff.ts turns the pairs into a verdict.
//
// --placebo pages (3 by default) serve the same document on both sides and get
// read the same way, in their own section. Identical bytes make any move there
// the runner's noise or a reach the byte hash can't see: Worker time to first
// byte, Early Hints, or what the page fetches after load. TTFB is read for that
// pool: on PR 1906's CI a 60 ms Worker delay moved FCP by 0 to 32 ms, too little
// for the pooled FCP test to flag.
//
// When the two checkouts serve the same bytes everywhere (lib/changed-pages.ts
// SERVED: the Worker bundle and its sources, the assets, the config, the Counter, the lockfile),
// nothing here can read a change: the documents match, and so does everything
// the placebo pages exist to catch. Then Chrome never launches and the report
// says so. In the 60 runs before 2026-12-06, 54 found no changed document and
// still spent a median 258 s in this step, boots included, on controls and
// placebos (gotcha 129). --only always reads.
//
// THE CONTROLS RUN EVERY TIME CHROME DOES, before the sweep, on a blocking-CSS fixture from HEAD on
// both sides: unplanted, nothing may move (the noise floor); with every
// stylesheet held 150 ms, FCP must move; with a 300px block pushed in above the
// content, and every document timed through a proxy that holds it 60 ms, CLS
// and TTFB must move. A planted control judges only its own metrics, and one
// that misses is read once more (readControl in lib/paint-diff.ts), about 30 s.
// A planted control that misses twice, or an unplanted one that moves, exits 2
// ("blind").
import { chromium } from "playwright-core";
import type { Browser, BrowserContext } from "playwright-core";
import { execFileSync } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { diffChannel } from "./lib/browser-channel.ts";
import { comparePages, servedHash } from "./lib/changed-pages.ts";
import { FLOOR, METRICS, P_MAX, commonestShifter, controlMisses, placeboRead, placeboSlice, readControl, verdict } from "./lib/paint-diff.ts";
import { bootSite } from "./lib/workerd-boot.ts";
import type { Metric, Pairs, Verdict } from "./lib/paint-diff.ts";

const root = fileURLToPath(new URL("..", import.meta.url));
const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    only: { type: "string" },
    runs: { type: "string", default: "9" },
    "max-pages": { type: "string", default: "12" },
    placebo: { type: "string", default: "3" },
    out: { type: "string" },
  },
});
if (positionals.length !== 1) {
  console.error("usage: bun run paint:diff <base-checkout> [--only /a,/b] [--runs 9] [--max-pages 12] [--placebo 3] [--out file.md]");
  process.exit(64);
}
const baseDir = resolve(positionals[0]);
if (!existsSync(join(baseDir, "node_modules"))) throw new Error(`${baseDir}: no node_modules (run \`bun install --frozen-lockfile\` there)`);
const runs = Number(values.runs);
// Five pairs cannot clear the two-sided sign test even when all five agree.
if (!Number.isInteger(runs) || runs < 6) throw new Error(`--runs: a whole number of at least 6, got ${values.runs}`);
const maxPages = Number(values["max-pages"]);
if (!Number.isInteger(maxPages) || maxPages < 1) throw new Error(`--max-pages: a whole number, got ${values["max-pages"]}`);
const placebo = Number(values.placebo);
if (!Number.isInteger(placebo) || placebo < 0) throw new Error(`--placebo: a whole number, got ${values.placebo}`);

/** The visitor modelled: a phone on the 50 Mbps link the byte decisions assume. */
const VIEWPORT = { width: 390, height: 844 };
const CPU_THROTTLE = 4;
const LINK = { offline: false, latency: 40, downloadThroughput: (50e6 / 8) | 0, uploadThroughput: (10e6 / 8) | 0 };
/** browser:check's settle: long enough for an island's fetch and swap to land under throttle. */
const SETTLE_MS = 1500;
const LANES = Number(process.env.LANES ?? 1);
const CONTROL_PAGE = "/__paint-control";
// The real pages may all load CSS without blocking paint. This fixture keeps
// one sheet render-blocking so its delayed-load control still tests FCP (gotcha 117).
const CONTROL_HTML =
  '<!doctype html><html lang="en"><head><meta charset="utf-8"><link rel="stylesheet" href="/luna.css"><title>Paint control</title></head><body><main><p>First paint control</p><p>Layout shift control</p><p>Stable content</p></main></body></html>';
/** What the FCP control holds every stylesheet for. Nine times FLOOR.fcp, so a reading that sees it can't mistake it for noise. */
const PLANT_CSS_MS = 150;
/** What the CLS control's proxy holds each timed document for: the Worker delay PR 1906 planted. */
const PLANT_DOC_MS = 60;

/** `shift` names the element behind most of the load's CLS, or is empty when nothing shifted. */
type Load = { status: number; shift: string } & Record<Metric, number>;
type Plant = (ctx: BrowserContext) => Promise<unknown>;
/** `doc` is the origin TTFB is timed against, when it differs from the one Chrome loads. */
type Side = { url: string; plant?: Plant; doc?: string };

/**
 * How long the Worker takes to answer a document request with headers, timed
 * from Node over loopback, off the emulated link. Chrome's navigation entry
 * can't read this: it applies the emulated latency as a minimum to headers, so
 * Worker time hides inside the 40 ms RTT. Measured on PR 1916, 2026-11-28: a
 * 20 ms Worker wait (curl: 5 to 28 ms) read +0 ms there, a 60 ms wait +30 ms.
 */
async function timeDocument(url: string): Promise<number> {
  const at = performance.now();
  const res = await fetch(url, { headers: { "sec-fetch-dest": "document" }, redirect: "manual" });
  const ttfb = performance.now() - at;
  await res.arrayBuffer();
  return ttfb;
}

/** One cold load. FCP is the browser's own entry; CLS sums every shift until the settle ends, as browser:check does. TTFB is timed just before it. */
declare global {
  // Set by load()'s init script in the page, read back after the load settles.
  var __paint: { cls: number; by: Map<string, number> } | undefined;
}

let tailp: Promise<void> = Promise.resolve();
async function gate(): Promise<() => void> {
  const before = tailp;
  let open = () => {};
  tailp = new Promise((r) => { open = r; });
  await before;
  return open;
}
const HOLD = Number(process.env.HOLD ?? 0);
async function load(browser: Browser, side: Side, path: string): Promise<Load> {
  const release = await gate();
  try { return await load1(browser, side, path, release); } finally { release(); }
}
async function load1(browser: Browser, side: Side, path: string, release: () => void): Promise<Load> {
  const ttfb = await timeDocument((side.doc ?? side.url) + path);
  const ctx = await browser.newContext({ viewport: VIEWPORT, isMobile: true, hasTouch: true, serviceWorkers: "block" });
  try {
    if (side.plant) await side.plant(ctx);
    const page = await ctx.newPage();
    const cdp = await ctx.newCDPSession(page);
    await cdp.send("Emulation.setCPUThrottlingRate", { rate: CPU_THROTTLE });
    await cdp.send("Network.enable");
    await cdp.send("Network.emulateNetworkConditions", LINK);
    await page.addInitScript(() => {
      const seen = { cls: 0, by: new Map<string, number>() };
      globalThis.__paint = seen;
      // A shift's sources are the elements that moved, largest first. The build
      // renames classes (gotcha 113), so an element is named by its tag, id and
      // opening text, which survive the rename; an image by its alt or file name.
      const name = (node: Node | null): string => {
        const el = node instanceof Element ? node : node?.parentElement;
        if (!el) return "";
        const words = el.textContent || el.getAttribute("alt") || (el.getAttribute("src") ?? "").split("/").pop() || "";
        const text = words.replace(/\s+/g, " ").trim().slice(0, 32).trim();
        return `${el.tagName.toLowerCase()}${el.id ? `#${el.id}` : ""}${text ? ` "${text}"` : ""}`;
      };
      // A layout-shift entry's value and sources are LayoutShift fields the DOM
      // typings don't declare, so they are read off the entry by name.
      const firstMoved = (entry: PerformanceEntry): Node | null => {
        const sources: unknown = Reflect.get(entry, "sources");
        const first: unknown = Array.isArray(sources) ? sources[0] : undefined;
        const node: unknown = first instanceof Object ? Reflect.get(first, "node") : null;
        return node instanceof Node ? node : null;
      };
      new PerformanceObserver((list) => {
        // No hadRecentInput skip: this sends no input, and under isMobile
        // Chrome flags every shift as following input (gotcha 102).
        for (const entry of list.getEntries()) {
          const value = Number(Reflect.get(entry, "value"));
          seen.cls += value;
          const label = name(firstMoved(entry));
          if (label && value > 0) seen.by.set(label, (seen.by.get(label) ?? 0) + value);
        }
      }).observe({ type: "layout-shift", buffered: true });
    });
    const response = await page.goto(side.url + path, { waitUntil: "load", timeout: 45_000 });
    if (HOLD) await page.waitForTimeout(HOLD);
    release();
    await page.waitForTimeout(SETTLE_MS - HOLD);
    const { fcp, cls, shift } = await page.evaluate(() => {
      const seen = globalThis.__paint;
      if (!seen) throw new Error("paint-diff: the init script never installed __paint");
      const top = [...seen.by].sort((x, y) => y[1] - x[1])[0];
      return { fcp: performance.getEntriesByName("first-contentful-paint")[0]?.startTime ?? Number.NaN, cls: seen.cls, shift: top?.[0] ?? "" };
    });
    return { status: response?.status() ?? 0, fcp, cls, ttfb, shift };
  } finally {
    await ctx.close();
  }
}

type Reading =
  ({ path: string; pairs: Record<Metric, Pairs>; shifts: { base: string[]; head: string[] } } & Record<Metric, Verdict>) | { path: string; skipped: string };

/** `runs` pairs, alternating which side loads first so neither always gets the warmer moment. */
async function compare(browser: Browser, base: Side, head: Side, path: string): Promise<Reading> {
  const a: Load[] = [];
  const b: Load[] = [];
  for (let i = 0; i < runs; i++) {
    if (i % 2) {
      b.push(await load(browser, head, path));
      a.push(await load(browser, base, path));
    } else {
      a.push(await load(browser, base, path));
      b.push(await load(browser, head, path));
    }
  }
  for (const [name, side] of [
    ["base", a],
    ["HEAD", b],
  ] as const) {
    const bad = side.find((l) => l.status < 200 || l.status > 299);
    if (bad) return { path, skipped: `${name} answered ${bad.status}` };
    if (side.some((l) => Number.isNaN(l.fcp))) return { path, skipped: `${name} never painted content` };
  }
  const pick = (metric: Metric): Pairs => ({ base: a.map((l) => l[metric]), head: b.map((l) => l[metric]) });
  const pairs = { fcp: pick("fcp"), cls: pick("cls"), ttfb: pick("ttfb") };
  const judged = (metric: Metric) => verdict(metric, pairs[metric].base, pairs[metric].head);
  const shifts = { base: a.map((l) => l.shift), head: b.map((l) => l.shift) };
  return { path, fcp: judged("fcp"), cls: judged("cls"), ttfb: judged("ttfb"), pairs, shifts };
}

/** `fn` over `items`, LANES at a time, answers in item order. */
async function inLanes<T, R>(items: readonly T[], fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  const queue = [...items.entries()];
  const lane = async () => {
    for (let next = queue.shift(); next !== undefined; next = queue.shift()) out[next[0]] = await fn(next[1]);
  };
  await Promise.all(Array.from({ length: LANES }, lane));
  return out;
}

/** Each control as [what it plants, the metrics it must move, or none for the noise floor]. */
async function controls(browser: Browser, head: string): Promise<{ blind: string[]; lines: string[] }> {
  const fixture =
    (plant?: Plant): Plant =>
    async (ctx) => {
      await ctx.route(
        (url) => url.pathname === CONTROL_PAGE,
        (route) => route.fulfill({ contentType: "text/html", body: CONTROL_HTML }),
      );
      if (plant) await plant(ctx);
    };
  const holdCss: Plant = (ctx) =>
    ctx.route(
      (url) => url.pathname.endsWith(".css"),
      async (route) => {
        await new Promise((r) => {
          setTimeout(r, PLANT_CSS_MS);
        });
        await route.continue();
      },
    );
  const pushDown: Plant = (ctx) =>
    ctx.addInitScript(() =>
      addEventListener("load", () =>
        setTimeout(() => document.querySelector("main")?.insertAdjacentHTML("afterbegin", '<div style="height:300px"></div>'), 300),
      ),
    );
  // A server between Node and HEAD's Worker that waits before forwarding: a
  // Worker delay over a real socket. It rides on the CLS control, whose
  // planted metric TTFB can't touch, so the controls stay at 3 cases (54
  // loads); a fourth would add about 35 s.
  const proxy = createServer((req, res) => {
    const forward = async () => {
      await new Promise((r) => {
        setTimeout(r, PLANT_DOC_MS);
      });
      // Only the path and query come from the request, so an absolute-form
      // request line can't point the proxy at another host.
      const asked = new URL(req.url ?? "/", "http://proxy.invalid");
      const target = new URL(head);
      target.pathname = asked.pathname;
      target.search = asked.search;
      const upstream = await fetch(target, { headers: { "sec-fetch-dest": "document" }, redirect: "manual" });
      res.writeHead(upstream.status, { "content-type": upstream.headers.get("content-type") ?? "text/plain" });
      res.end(Buffer.from(await upstream.arrayBuffer()));
    };
    forward().catch((error: unknown) => {
      res.writeHead(502, { "content-type": "text/plain" });
      res.end(String(error));
    });
  });
  await new Promise<void>((done) => {
    proxy.listen(0, "127.0.0.1", done);
  });
  const address = proxy.address();
  if (address === null || !(address instanceof Object))
    throw new Error(`paint-diff: the hold proxy is not listening on a TCP port (address ${JSON.stringify(address)})`);
  const held = `http://127.0.0.1:${address.port}`;
  const cases: [string, Plant | undefined, string | undefined, Metric[] | null][] = [
    ["nothing planted", undefined, undefined, null],
    [`every stylesheet held ${PLANT_CSS_MS} ms`, holdCss, undefined, ["fcp"]],
    [`a 300px block pushed in above the content and each document held ${PLANT_DOC_MS} ms`, pushDown, held, ["cls", "ttfb"]],
  ];
  const blind: string[] = [];
  const lines: string[] = [];
  const results = await inLanes(cases, ([, plant, doc, must]) =>
    readControl(
      must,
      () => compare(browser, { url: head, plant: fixture() }, { url: head, plant: fixture(plant), doc }, CONTROL_PAGE),
      (reading) => (isRead(reading) ? controlMisses(must, reading) : []),
    ),
  );
  for (const [n, [what, , , must]] of cases.entries()) {
    const { readings, misses } = results[n];
    for (const [i, reading] of readings.filter(isRead).entries()) {
      const shifter = must?.includes("cls") ? commonestShifter(reading.shifts.head) : null;
      lines.push(
        `${what}${i ? ", read again after a miss" : ""}: ${METRICS.map((m) => `${m.toUpperCase()} ${signed(reading[m].delta, unit(m))}${reading[m].moved ? " (moved)" : ""}`).join(", ")}${shifter ? `; the shift came from \`${shifter.label}\` in ${shifter.loads} of ${runs} loads` : ""}`,
      );
    }
    const r = readings[readings.length - 1];
    if (!isRead(r)) {
      blind.push(`the control page ${CONTROL_PAGE} was not read with ${what}: ${r.skipped}`);
      continue;
    }
    for (const metric of misses)
      blind.push(
        `${metric}: ${what} on ${CONTROL_PAGE} ${must ? "read" : "flagged"} ${signed(r[metric].delta, unit(metric))}${must ? ", not flagged in 2 readings" : " that nothing planted"}`,
      );
  }
  proxy.close();
  return { blind, lines };
}

const signed = (n: number, unit = "") => `${n >= 0 ? "+" : ""}${unit === "ms" ? Math.round(n) : n.toFixed(3)}${unit ? ` ${unit}` : ""}`;
const unit = (metric: Metric) => (metric === "cls" ? "" : "ms");

/**
 * The pages to read: --only as given, otherwise every manifest page whose
 * served document differs between the two, and `same`: --placebo pages whose
 * document is identical on both sides.
 */
async function pagesToRead(base: string, head: string): Promise<{ read: string[]; changed: number; left: string[]; same: string[] }> {
  if (values.only) return { read: values.only.split(","), changed: 0, left: [], same: [] };
  const { changed, unchanged } = await comparePages(base, head, `${root}config/site-manifest.json`);
  const commit = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" });
  return { read: changed.slice(0, maxPages), changed: changed.length, left: changed.slice(maxPages), same: placeboSlice(unchanged, placebo, commit) };
}

type Read = Extract<Reading, { pairs: unknown }>;
/** A table row: one page, or the pooled placebo pages. */
type Row = ({ path: string } & Record<Metric, Verdict>) | { path: string; skipped: string };
const isRead = (r: Reading): r is Read => !("skipped" in r);
/** Whether a verdict counts as moved, given what the placebo pages read on its metric. */
type Judge = (metric: Metric, v: Verdict) => "moved" | "noise" | "flat";

function table(readings: Row[], judge: Judge): string[] {
  const ms = (n: number) => `${Math.round(n)} ms`;
  const cls = (n: number) => n.toFixed(3);
  const mark = { moved: " **moved**", noise: " (within placebo noise)", flat: "" };
  const cell = (metric: Metric, v: Verdict) => `${signed(v.delta, unit(metric))}${mark[judge(metric, v)]}`;
  const value = (metric: Metric, n: number) => (metric === "cls" ? cls(n) : ms(n));
  const head = METRICS.map((m) => `${m.toUpperCase()} base | ${m.toUpperCase()} HEAD | change`).join(" | ");
  const out = ["", `| page | ${head} |`, `|---|${"--:|".repeat(3 * METRICS.length)}`];
  for (const r of readings) {
    if ("skipped" in r) out.push(`| \`${r.path}\` | | | ${r.skipped} |${" |".repeat(3 * METRICS.length - 3)}`);
    else out.push(`| \`${r.path}\` | ${METRICS.map((m) => `${value(m, r[m].base)} | ${value(m, r[m].head)} | ${cell(m, r[m])}`).join(" | ")} |`);
  }
  return out;
}

/** For each read page where either side shifted: which element moved most, in how many loads. */
function shifted(readings: Reading[]): string[] {
  const side = (labels: string[]) => {
    const s = commonestShifter(labels);
    return s ? `\`${s.label}\` in ${s.loads} of ${labels.length} loads` : "nothing";
  };
  const lines = readings
    .filter(isRead)
    .filter((r) => r.shifts.base.some(Boolean) || r.shifts.head.some(Boolean))
    .map((r) => `- \`${r.path}\`: base ${side(r.shifts.base)}; HEAD ${side(r.shifts.head)}`);
  return lines.length
    ? ["", "#### What shifted", "", "The element behind most of each load's layout shift, named by tag, id and opening text:", "", ...lines]
    : [];
}

function report(readings: Reading[], placebos: Reading[], changed: number, left: string[], control: string[], seconds: number): string {
  const read = placebos.filter(isRead);
  const pooled = (metric: Metric) =>
    placeboRead(
      metric,
      read.map((r) => r.pairs[metric]),
    );
  const placebo = read.length ? { fcp: pooled("fcp"), cls: pooled("cls"), ttfb: pooled("ttfb") } : undefined;
  // A changed page that moved no more than a lone placebo page did is within this run's noise.
  const judgeChanged: Judge = (metric, v) => (!v.moved ? "flat" : Math.abs(v.delta) <= (placebo?.[metric].band ?? 0) ? "noise" : "moved");
  const judgePlacebo: Judge = (metric, v) => (!v.moved ? "flat" : placebo?.[metric].pooled.moved ? "moved" : "noise");
  const moved = readings.filter(isRead).filter((r) => METRICS.some((m) => judgeChanged(m, r[m]) === "moved")).length;
  const out = ["<!-- paint-diff -->", "### First paint, layout shift and first byte vs merge base", ""];
  out.push(
    readings.length === 0
      ? "No page serves a different document, so no changed page was read."
      : `${moved} of ${readings.length} page(s) moved. Chrome at ${VIEWPORT.width}px, ${CPU_THROTTLE}x CPU, ${LINK.downloadThroughput / 125000} Mbps and ${LINK.latency} ms RTT, ${runs} cold loads per side, base and HEAD back to back.`,
  );
  if (!values.only)
    out.push(`${changed} page(s) serve a different document${left.length ? `; the first ${readings.length} were read, and ${left.join(", ")} were not` : ""}.`);
  if (readings.length) out.push(...table(readings, judgeChanged), ...shifted(readings));
  if (placebos.length) {
    const together = placebo ? METRICS.filter((m) => placebo[m].pooled.moved) : [];
    const alone = read.filter((r) => METRICS.some((m) => judgePlacebo(m, r[m]) === "noise")).length;
    const all = placebo ? [{ path: `all ${read.length}, pooled`, fcp: placebo.fcp.pooled, cls: placebo.cls.pooled, ttfb: placebo.ttfb.pooled }] : [];
    out.push(
      "",
      "#### Pages that serve the same document",
      "",
      together.length
        ? `Pooled, these pages moved on ${together.map((m) => m.toUpperCase()).join(" and ")} without a byte change. The documents are identical, so the cause is in how they were served (the Worker, Early Hints, a header the hash skips) or in what they fetch after load.`
        : alone
          ? `${alone} of ${placebos.length} passed the test alone, on identical bytes, and the pool did not. That is the runner's noise, so a changed page that moved no more than it is marked as within it.`
          : `${placebos.length} sampled page(s) with identical bytes on both sides read flat, alone and pooled.`,
      ...table([...placebos, ...all], judgePlacebo),
    );
  }
  out.push(
    "",
    `<details><summary>How a change is called moved, and the controls (${Math.round(seconds)} s)</summary>`,
    "",
    `Each change is the median of HEAD minus base over the ${runs} pairs. It is **moved** when a sign test puts the split under p ${P_MAX} and the median is at least ${FLOOR.fcp} ms of FCP, ${FLOOR.cls} of CLS or ${FLOOR.ttfb} ms of TTFB (tools/lib/paint-diff.ts). TTFB is how long the Worker takes to send a document's headers, timed from the runner process before each load, since Chrome's emulated latency hides anything under it. Advisory: nothing here fails the PR.`,
    "",
    "The same-document pages are a slice of the unchanged ones, turned by the HEAD commit so each push reads different ones. Identical bytes make them a placebo: a move there is the runner or the serving path, never the document.",
    "",
    `Controls on \`${CONTROL_PAGE}\`, HEAD against itself. A planted control must move its own metric; only the unplanted one judges both:`,
    "",
    ...control.map((l) => `- ${l}`),
    "",
    "</details>",
    "",
  );
  return out.join("\n");
}

const started = performance.now();
const [base, head] = await Promise.all([bootSite({ root: baseDir, seed: false }), bootSite({ seed: false })]);
let code = 0;
try {
  if (!values.only && servedHash(baseDir) === servedHash(root)) {
    const markdown = [
      "<!-- paint-diff -->",
      "### First paint, layout shift and first byte vs merge base",
      "",
      "Both checkouts serve identical bytes: the built Worker and assets, the Worker config, the Counter and the lockfile. Nothing here could move, so Chrome was not launched.",
      "",
    ].join("\n");
    console.log("paint:diff: base and HEAD serve identical bytes; not reading");
    if (values.out) writeFileSync(values.out, markdown);
    else console.log(`\n${markdown}`);
  } else {
    const browser = await chromium.launch({ channel: diffChannel(), headless: true });
    try {
      const { blind, lines } = await controls(browser, head.url);
      for (const line of lines) console.log(`control  ${line}`);
      if (blind.length) {
        for (const line of blind) console.error(`paint:diff is BLIND. ${line}`);
        code = 2;
      } else {
        const { read, changed, left, same } = await pagesToRead(base.url, head.url);
        console.log(`paint:diff: ${values.only ? "reading" : `${changed} page(s) serve a different document; reading`} ${read.join(", ") || "none"}`);
        if (same.length) console.log(`paint:diff: and ${same.join(", ")}, which serve the same document on both sides`);
        const readOne = async (path: string): Promise<Reading> => {
          const at = performance.now();
          const r = await compare(browser, { url: base.url }, { url: head.url }, path);
          const took = `${((performance.now() - at) / 1000).toFixed(0)} s`;
          if (process.env.PROBE && !("skipped" in r)) console.log("PAIRS " + JSON.stringify({ path, pairs: r.pairs }));
          console.log(
            "skipped" in r
              ? `${path}  skipped: ${r.skipped}`
              : `${path}  ${METRICS.map((m) => `${m.toUpperCase()} ${signed(r[m].delta, unit(m))} p=${r[m].p.toFixed(3)}`).join("  ")}  (${took})`,
          );
          return r;
        };
        const all = await inLanes([...read, ...same], readOne);
        const readings = all.slice(0, read.length);
        const placebos = all.slice(read.length);
        const markdown = report(readings, placebos, changed, left, lines, (performance.now() - started) / 1000);
        if (values.out) writeFileSync(values.out, markdown);
        else console.log(`\n${markdown}`);
      }
    } finally {
      await browser.close();
    }
  }
} finally {
  await Promise.all([base, head].map((side) => side.stop()));
}
process.exit(code);
