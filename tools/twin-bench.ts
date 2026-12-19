#!/usr/bin/env node
// twin-bench.ts: `bun run twin:bench`. A JS component and its HTML/CSS twin,
// measured side by side: bytes, pixels, keyboard, and work per press.
//
//   bun run twin:bench                              # bytes, parity, behave and perf, 3 engines
//   bun run twin:bench -- --measure bytes,parity    # some readings
//   bun run twin:bench -- --measure perf --skip-rows --fieldset   # the 4,750-row variants
//   bun run twin:bench -- --engines chromium --out .twins          # one engine, results as JSON
//
// /garage/html-over-js was measured with this on 2026-11-27. The twins in
// tools/fixtures/twins/ are the pages that run used, rebuilt on 2026-11-28 from
// 8e35dff7 (main then) and checked against it byte for byte: every bytes
// reading on the page came out the same. They are pinned on purpose, because
// PR 1891 deletes the JS versions they were cut from. model.json names the
// filter groups. The sibling twin, the sibling twin in a fieldset and the long
// tables are derived from the pinned radio twin (lib/twin-fixtures.ts).
//
// Four readings, each against its twin:
//
//   bytes   each component through this site's own pipeline (Oxc for script,
//           Lightning CSS, the HTML minifier), then brotli q11 over the whole
//           page, since a component compresses against its page.
//   parity  screenshots of <main> (or the page, for a dialog or popover) and
//           its text, at load and after each press, in the same order on both
//           twins. A state is identical when 0 pixels differ.
//   behave  Tab stops, the arrow keys, Space, Enter, reload, JS off, and the
//           first lines of the accessibility tree.
//   perf    ms from a click's capture to the forced layout after its
//           handlers, per press, at 19, 950 and 4,750 rows. Served cross-origin
//           isolated so timers resolve below 1 ms, and Chromium also runs at 4x
//           CPU throttle. --skip-rows adds content-visibility, grid rows and
//           both at 4,750 rows, with a checkVisibility() reading of whether the
//           engine skipped the last row; --fieldset adds the sibling twin in a
//           fieldset at each size.
//
// THE CONTROLS RUN EVERY TIME, in each engine, before the readings they guard:
// parity reads the tabs JS twin against itself (nothing may differ) and
// against itself with 0.3px of letter-spacing (some state must); perf reads
// the tabs JS twin with a 20 ms busy-wait in its click handler, which must
// add at least 18 ms. A control that misses exits 2 ("blind"). bytes is
// deterministic; behave reads facts a person can repeat by hand, and has no
// control.
//
// luna.css comes from src/styles/ at run time, so the pixels are this tree's
// Luna; both twins of a pair load the same sheet, which is what parity
// compares.
import { chromium, firefox, webkit } from "playwright-core";
import type { Browser, BrowserType, Page } from "playwright-core";
import { PNG } from "playwright-core/lib/utilsBundle";
import { createServer } from "node:http";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { brotliCompressSync, constants } from "node:zlib";
import { minifySync } from "oxc-minify";
import { chromeChannel } from "./lib/browser-channel.ts";
import { parseCss } from "./lib/css-parse.ts";
import { minifyHtml } from "./lib/html-minify.ts";
import { OXC_MINIFY_OPTIONS } from "./lib/oxc-minify-options.ts";
import { changedPixels, median } from "./lib/parity-diff.ts";
import type { PixelDiff } from "./lib/parity-diff.ts";
import { GRID_ROWS, SKIP_ROWS, inFieldset, repeatJsRows, repeatRows, siblingOf, slowed, slowedChange, withRule } from "./lib/twin-fixtures.ts";
import type { Group } from "./lib/twin-fixtures.ts";

const root = fileURLToPath(new URL("..", import.meta.url));
const FIXTURES = join(root, "tools/fixtures/twins");
const MEASURES = ["bytes", "parity", "behave", "perf"] as const;
type Measure = (typeof MEASURES)[number];

const { values } = parseArgs({
  options: {
    measure: { type: "string", default: MEASURES.join(",") },
    engines: { type: "string", default: "chromium,firefox,webkit" },
    "skip-rows": { type: "boolean", default: false },
    fieldset: { type: "boolean", default: false },
    clicks: { type: "string", default: "40" },
    out: { type: "string" },
  },
});
const isMeasure = (name: string): name is Measure => (MEASURES as readonly string[]).includes(name);
const measures = values.measure.split(",").map((m) => {
  if (!isMeasure(m)) throw new Error(`--measure: ${m} is not one of ${MEASURES.join(", ")}`);
  return m;
});
const ENGINES: Record<string, [BrowserType, { channel?: string }]> = {
  chromium: [chromium, { channel: chromeChannel() }],
  firefox: [firefox, {}],
  webkit: [webkit, {}],
};
const engineNames = values.engines.split(",");
for (const name of engineNames) if (!(name in ENGINES)) throw new Error(`--engines: ${name} is not one of ${Object.keys(ENGINES).join(", ")}`);
const CLICKS = Number(values.clicks);
if (!Number.isInteger(CLICKS) || CLICKS < 8) throw new Error(`--clicks: a whole number of at least 8, got ${values.clicks}`);

const VIEWPORT = { width: 900, height: 700 };
const PLANT_WORK_MS = 20;
/** The busy-wait, less a little slack for the timer. */
const PLANT_WORK_MIN_MS = 18;
const ROW_COPIES = [1, 50, 250];

// ---- the pages: pinned twins, plus the variants built from them -------------

const pinned = (name: string) => readFileSync(join(FIXTURES, `${name}.html`), "utf8");
const groups: Group[] = JSON.parse(readFileSync(join(FIXTURES, "model.json"), "utf8")).groups;
const pages = new Map<string, string>();
const pageNamed = (name: string) => {
  const page = pages.get(name);
  if (page === undefined) throw new Error(`twin-bench has no page named ${name}`);
  return page;
};
for (const name of ["tabs-js", "tabs-radio", "filter-js", "filter-radio", "dialog-js", "dialog-html", "pop-js", "pop-html"]) pages.set(name, pinned(name));
const sibling = siblingOf(pinned("filter-radio"), groups);
pages.set("filter-sibling", sibling);
pages.set("filter-sibling-fs", inFieldset(sibling));
pages.set("tabs-slow", slowed(pinned("tabs-js"), PLANT_WORK_MS));
pages.set("tabs-radio-slow", slowedChange(pinned("tabs-radio"), PLANT_WORK_MS));
for (const copies of ROW_COPIES) {
  const radio = repeatRows(pinned("filter-radio"), copies);
  const sibling = siblingOf(radio, groups);
  pages.set(`filter${copies}-js`, repeatJsRows(pinned("filter-js"), copies));
  pages.set(`filter${copies}-radio`, radio);
  pages.set(`filter${copies}-sibling`, sibling);
  pages.set(`filter${copies}-sibling-fs`, inFieldset(sibling));
}
const ROW_VARIANTS: Record<string, string> = { cv: SKIP_ROWS, grid: GRID_ROWS, "grid-cv": GRID_ROWS + SKIP_ROWS };
for (const twin of ["js", "radio", "sibling"])
  for (const [name, rule] of Object.entries(ROW_VARIANTS)) pages.set(`filter250-${twin}-${name}`, withRule(pageNamed(`filter250-${twin}`), name, rule));
const luna = readFileSync(join(root, "src/styles/luna.css"));

// Cross-origin isolated, so performance.now() resolves below 1 ms in every engine.
const server = createServer((req, res) => {
  const path = new URL(req.url ?? "/", "http://x").pathname;
  const headers = { "cross-origin-opener-policy": "same-origin", "cross-origin-embedder-policy": "require-corp" };
  const page = pages.get(path.slice(1).replace(/\.html$/, ""));
  if (path === "/luna.css") res.writeHead(200, { ...headers, "content-type": "text/css" }).end(luna);
  else if (page === undefined) res.writeHead(404).end();
  else res.writeHead(200, { ...headers, "content-type": "text/html; charset=utf-8" }).end(page);
});
await new Promise<void>((done) => {
  server.listen(0, "127.0.0.1", done);
});
const address = server.address();
if (address === null || !(address instanceof Object))
  throw new Error(`twin-bench: the server is not listening on a TCP port (address ${JSON.stringify(address)})`);
const base = `http://127.0.0.1:${address.port}`;

async function open(browser: Browser, name: string, options: { javaScriptEnabled?: boolean } = {}) {
  const ctx = await browser.newContext({ viewport: VIEWPORT, deviceScaleFactor: 1, reducedMotion: "reduce", ...options });
  // The fixtures link MDN and /writing; nothing off this server may load or be navigated to.
  await ctx.route(
    (url) => !url.href.startsWith(base),
    (route) => route.abort(),
  );
  const page = await ctx.newPage();
  await page.goto(`${base}/${name}.html`, { waitUntil: "load" });
  await page.waitForTimeout(300);
  return { ctx, page };
}

const results: Partial<Record<Measure, unknown[]>> = {};
const blind: string[] = [];

// ---- bytes ------------------------------------------------------------------

const PAIRS: [string, string, string][] = [
  ["tabs", "tabs-js", "tabs-radio"],
  ["filter", "filter-js", "filter-radio"],
  ["filter, sibling", "filter-js", "filter-sibling"],
  ["filter, sibling in fieldset", "filter-js", "filter-sibling-fs"],
  ["dialog", "dialog-js", "dialog-html"],
  ["popover", "pop-js", "pop-html"],
];

function bytes() {
  const br = (s: string) => brotliCompressSync(Buffer.from(s), { params: { [constants.BROTLI_PARAM_QUALITY]: 11 } }).length;
  const len = (s: string) => Buffer.byteLength(s);
  const js = (s: string) => (s ? minifySync("c.js", s, OXC_MINIFY_OPTIONS).code : "");
  const css = (s: string) => (s ? parseCss("c.css", s, { minify: true }) : "");
  const pick = (page: string, re: RegExp) => page.match(re)?.[1] ?? "";
  const measure = (name: string) => {
    const page = pageNamed(name);
    const part = {
      css: css(pick(page, /<style id="c-css">([\s\S]*?)<\/style>/)),
      html: minifyHtml(pick(page, /<!--c-->([\s\S]*?)<!--\/c-->/)),
      js: js(pick(page, /<script id="c-js">([\s\S]*?)<\/script>/)),
    };
    const whole = minifyHtml(
      page
        .replace(/<style>([\s\S]*?)<\/style>/, (_, s: string) => `<style>${css(s)}</style>`)
        .replace(/<style id="c-css">([\s\S]*?)<\/style>/, (_, s: string) => `<style id="c-css">${css(s)}</style>`)
        .replace(/<script id="c-js">([\s\S]*?)<\/script>/, (_, s: string) => `<script id="c-js">${js(s)}</script>`),
    );
    return { css: len(part.css), html: len(part.html), js: len(part.js), pageBr: br(whole) };
  };
  const rows = PAIRS.map(([pair, a, b]) => ({ pair, jsTwin: measure(a), htmlTwin: measure(b) }));
  for (const r of rows)
    console.log(
      `bytes    ${r.pair}: page brotli ${r.jsTwin.pageBr} -> ${r.htmlTwin.pageBr} B (${r.htmlTwin.pageBr - r.jsTwin.pageBr >= 0 ? "+" : ""}${r.htmlTwin.pageBr - r.jsTwin.pageBr}), min css+html+js ${r.jsTwin.css}+${r.jsTwin.html}+${r.jsTwin.js} -> ${r.htmlTwin.css}+${r.htmlTwin.html}+${r.htmlTwin.js}`,
    );
  return rows;
}

// ---- parity -----------------------------------------------------------------

type Step = { name: string; run: (p: Page) => Promise<void>; shoot: "main" | "page" };
const settle = (ms: number) => async (p: Page) => {
  await p.mouse.move(1, 1);
  await p.waitForTimeout(ms);
};
const press = (text: string) => async (p: Page) => {
  await p.getByText(text, { exact: true }).first().click();
  await settle(700)(p);
};
const loaded: Step = { name: "load", run: async () => {}, shoot: "main" };
const SUITES: Record<string, [string, string, Step[]]> = {
  tabs: [
    "tabs-js",
    "tabs-radio",
    [loaded, ...["first paint", "bytes", "ship", "first paint"].map((t, i) => ({ name: `${i + 1}:${t}`, run: press(t), shoot: "main" as const }))],
  ],
  filter: [
    "filter-js",
    "filter-radio",
    [loaded, ...[...groups.slice(1).map((g) => g.label), groups[0].label].map((t, i) => ({ name: `${i + 1}:${t}`, run: press(t), shoot: "main" as const }))],
  ],
  dialog: [
    "dialog-js",
    "dialog-html",
    [
      { name: "open", run: press("About Notepad"), shoot: "page" },
      {
        name: "esc",
        run: async (p) => {
          await p.keyboard.press("Escape");
          await settle(300)(p);
        },
        shoot: "page",
      },
      { name: "reopen", run: press("About Notepad"), shoot: "page" },
      {
        name: "backdrop",
        run: async (p) => {
          await p.mouse.click(8, 8);
          await settle(300)(p);
        },
        shoot: "page",
      },
      { name: "reopen2", run: press("About Notepad"), shoot: "page" },
      { name: "ok", run: press("OK"), shoot: "page" },
    ],
  ],
  popover: [
    "pop-js",
    "pop-html",
    [
      { name: "open", run: press("open note"), shoot: "page" },
      {
        name: "close",
        run: async (p) => {
          await p.getByLabel("Close").click();
          await settle(300)(p);
        },
        shoot: "page",
      },
    ],
  ],
};
SUITES["sibling"] = ["filter-js", "filter-sibling", SUITES.filter[2]];
SUITES["sibling-fs"] = ["filter-js", "filter-sibling-fs", SUITES.filter[2]];

type Shot = { png: Buffer; text: string };
async function walk(browser: Browser, name: string, steps: Step[], plant?: string): Promise<Shot[]> {
  const { ctx, page } = await open(browser, name);
  try {
    if (plant) await page.addStyleTag({ content: plant });
    const shots: Shot[] = [];
    for (const step of steps) {
      await step.run(page);
      const png = step.shoot === "main" ? await page.locator("main").screenshot() : await page.screenshot();
      // Text from what the screenshot covers: a dialog or popover may live outside <main> in one twin and inside it in
      // the other. A visually hidden <legend> still reads in innerText; it isn't what the reader sees.
      const text = await page.evaluate((whole) => {
        const legends = [...document.querySelectorAll("legend")];
        for (const l of legends) l.style.display = "none";
        const read = (whole ? document.body : document.querySelector("main"))?.innerText ?? "";
        for (const l of legends) l.style.display = "";
        return read;
      }, step.shoot === "page");
      shots.push({ png, text });
    }
    return shots;
  } finally {
    await ctx.close();
  }
}

const diff = (a: Buffer, b: Buffer) => changedPixels(PNG.sync.read(a), PNG.sync.read(b));
const zero = (d: PixelDiff) => "changed" in d && d.changed === 0;
const show = (d: PixelDiff) => ("changed" in d ? `${d.changed} px` : d.resized);

async function parity(browser: Browser, engine: string) {
  // Controls: the tabs JS twin against itself, then against itself with a plant.
  const tabSteps = SUITES.tabs[2];
  const same = await walk(browser, "tabs-js", tabSteps);
  const again = await walk(browser, "tabs-js", tabSteps);
  const planted = await walk(browser, "tabs-js", tabSteps, "main{letter-spacing:.3px}");
  const noise = same.map((s, i) => diff(s.png, again[i].png)).filter((d) => !zero(d));
  if (noise.length) blind.push(`${engine} parity: the tabs JS twin differs from itself (${noise.map(show).join(", ")})`);
  if (same.every((s, i) => zero(diff(s.png, planted[i].png)))) blind.push(`${engine} parity: 0.3px of letter-spacing changed no state`);
  console.log(
    `control  ${engine}  parity: self ${noise.length} of ${same.length} states differ; planted ${same.filter((s, i) => !zero(diff(s.png, planted[i].png))).length} of ${same.length}`,
  );
  const rows: { engine: string; suite: string; states: { step: string; pixels: PixelDiff; textSame: boolean }[] }[] = [];
  for (const [suite, [jsName, htmlName, steps]] of Object.entries(SUITES)) {
    const a = await walk(browser, jsName, steps);
    const b = await walk(browser, htmlName, steps);
    const states = steps.map((s, i) => ({ step: s.name, pixels: diff(a[i].png, b[i].png), textSame: a[i].text === b[i].text }));
    const identical = states.filter((s) => zero(s.pixels)).length;
    const worst = states.map((s) => ("changed" in s.pixels ? s.pixels.changed : Number.POSITIVE_INFINITY)).reduce((m, n) => Math.max(m, n), 0);
    console.log(
      `parity   ${engine}  ${suite}: ${identical} of ${states.length} states identical, most ${Number.isFinite(worst) ? `${worst} px` : "a size change"} apart; text differs in ${states.filter((s) => !s.textSame).length}`,
    );
    rows.push({ engine, suite, states });
  }
  return rows;
}

// ---- behave -----------------------------------------------------------------

// What the reader sees as picked: the visible panel's title for tabs, the count text for the filter.
const SEEN: Record<string, string> = {
  tabs: `(() => { const h = [...document.querySelectorAll(".mode-output h3")].find((e) => e.offsetParent !== null); return h ? h.textContent : "(none)"; })()`,
  filter: `(() => { const c = [...document.querySelectorAll(".hf-count, .hf-count span")].reverse().find((e) => e.offsetParent !== null && e.textContent); const n = [...document.querySelectorAll(".hf-table tbody tr")].filter((r) => r.offsetParent !== null).length; const f = document.querySelectorAll(".hf-filters button, .hf-filters label").length; return (c ? c.textContent : "(no count)") + " / " + n + " rows / " + f + " filters"; })()`,
};
const FOCUSED = `(() => { const a = document.activeElement; if (!a || a === document.body) return "body"; const t = a.tagName === "INPUT" ? (a.labels && a.labels[0] ? a.labels[0].textContent : a.parentElement.textContent) : a.textContent; return a.tagName.toLowerCase() + ":" + (t || "").trim().slice(0, 18); })()`;
/** The options a reader picks from, in order: the buttons, or the radios behind the labels. */
const OPTIONS = ".modebar .xp-button, .modebar input, .hf-filters button, .hf-demo input[type=radio], .hf-filters input";

type Behaviour = {
  engine: string;
  twin: string;
  tabStops: number;
  arrowRightPicks: boolean;
  spacePicks: boolean;
  enterPicks: boolean;
  reloadKeepsPick: boolean;
  aria: string;
  jsOff: string;
};

async function behave(browser: Browser, engine: string) {
  const rows: Behaviour[] = [];
  for (const [kind, twins] of [
    ["tabs", ["tabs-js", "tabs-radio"]],
    ["filter", ["filter-js", "filter-radio", "filter-sibling", "filter-sibling-fs"]],
  ] as const) {
    for (const name of twins) {
      const seen = (p: Page) => p.evaluate<string>(SEEN[kind]);
      let { ctx, page } = await open(browser, name);
      // Tab from the top, counting stops inside the component.
      const stops: string[] = [];
      for (let i = 0; i < 16; i++) {
        await page.keyboard.press("Tab");
        const at = await page.evaluate<string>(FOCUSED);
        if (at === "body" && stops.length) break;
        if (await page.evaluate((sel) => !!document.activeElement?.matches(sel), OPTIONS)) stops.push(at);
      }
      // Focus an option directly, so no link before it takes the keys.
      const keyPicks = async (nth: number, key: string) => {
        await page.reload();
        await page.locator(OPTIONS).nth(nth).focus();
        const before = await seen(page);
        await page.keyboard.press(key);
        return (await seen(page)) !== before;
      };
      const arrowRightPicks = await keyPicks(0, "ArrowRight");
      const spacePicks = await keyPicks(1, "Space");
      const enterPicks = await keyPicks(1, "Enter");
      // Pick the third option, reload, and read what shows.
      await page.reload();
      await page.locator(".modebar .xp-button, .modebar label, .hf-filters button, .hf-filters label").nth(2).click();
      const picked = await seen(page);
      await page.reload();
      await page.waitForTimeout(200);
      const reloadKeepsPick = (await seen(page)) === picked;
      const aria = (await page.locator(kind === "tabs" ? ".modebar" : ".hf-filters").ariaSnapshot()).split("\n").slice(0, 2).join(" | ").slice(0, 100);
      await ctx.close();
      ({ ctx, page } = await open(browser, name, { javaScriptEnabled: false }));
      const jsOff = (await seen(page)).slice(0, 48);
      await ctx.close();
      const r: Behaviour = { engine, twin: name, tabStops: stops.length, arrowRightPicks, spacePicks, enterPicks, reloadKeepsPick, aria, jsOff };
      console.log(
        `behave   ${engine}  ${name}: Tab stops ${r.tabStops}, ArrowRight ${r.arrowRightPicks ? "picks" : "no"}, Space ${r.spacePicks ? "picks" : "no"}, Enter ${r.enterPicks ? "picks" : "no"}, reload ${r.reloadKeepsPick ? "keeps" : "resets"}, JS off: ${r.jsOff}`,
      );
      rows.push(r);
    }
  }
  return rows;
}

// ---- perf -------------------------------------------------------------------

// A click's capture on window starts the clock; its bubble back to window forces layout and stops it.
// A label forwards a second, synthetic click to its input; skipping inputs counts the press once.
// That input flips and fires change only after the label's click has bubbled, so a change
// forces layout again and its reading replaces the press's: stopping at the label's bubble
// read 0 ms for every radio twin (2026-11-30, the change control's red run).
const WORK_PROBE = `window.__work = []; var __t0 = 0, __open = false;
function __stop() { document.body.offsetHeight; var w = performance.now() - __t0; if (__open) __work.push(w); else __work[__work.length - 1] = w; __open = false; }
addEventListener("click", function (e) { if (e.target && e.target.tagName !== "INPUT") { __t0 = performance.now(); __open = true; } }, true);
addEventListener("click", function (e) { var t = e.target; if (!t || t.tagName === "INPUT") return; __stop(); });
addEventListener("change", __stop);`;
const quantile = (xs: number[], q: number) => {
  const sorted = xs.toSorted((x, y) => x - y);
  return sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))];
};

async function workPerPress(browser: Browser, name: string, labels: string[], throttle: number) {
  const ctx = await browser.newContext({ viewport: VIEWPORT, reducedMotion: "reduce" });
  try {
    await ctx.route(
      (url) => !url.href.startsWith(base),
      (route) => route.abort(),
    );
    const page = await ctx.newPage();
    await page.addInitScript(WORK_PROBE);
    if (throttle > 1) await (await ctx.newCDPSession(page)).send("Emulation.setCPUThrottlingRate", { rate: throttle });
    await page.goto(`${base}/${name}.html`, { waitUntil: "load" });
    await page.waitForTimeout(100);
    const isolated = await page.evaluate("self.crossOriginIsolated");
    // Whether the engine skipped rendering a far-offscreen row: read on a cell, since a skipped row's own box still renders.
    const skip = await page.evaluate(() => {
      const td = document.querySelector(".hf-table tbody tr:last-child td");
      if (!td) return "n/a";
      return td.checkVisibility({ contentVisibilityAuto: true }) ? "rendered" : "skipped";
    });
    let configRows: number | undefined;
    for (let i = 0; i < CLICKS; i++) {
      const label = labels[i % labels.length];
      await page.getByText(label, { exact: true }).first().click();
      await page.waitForTimeout(60);
      // Sanity: "config" keeps 2 rows per copy of the 19.
      if (label === "config" && configRows === undefined)
        configRows = await page.evaluate(
          () => [...document.querySelectorAll(".hf-table tbody tr")].filter((r) => getComputedStyle(r).display !== "none").length,
        );
    }
    const work: number[] = await page.evaluate("window.__work");
    return { work, isolated, skip, configRows };
  } finally {
    await ctx.close();
  }
}

async function perf(browser: Browser, engine: string) {
  const tabLabels = ["bytes", "ship", "first paint"];
  const filterLabels = groups.map((g) => g.label);
  const runs: [string, number][] = engine.startsWith("chromium")
    ? [
        ["", 1],
        [" 4x", 4],
      ]
    : [["", 1]];
  const rows: { engine: string; twin: string; workP50: number; workP90: number; presses: number; skip: string; configRows: number | undefined }[] = [];
  for (const [suffix, throttle] of runs) {
    const tag = `${engine}${suffix}`;
    const fast = await workPerPress(browser, "tabs-js", tabLabels, throttle);
    const slow = await workPerPress(browser, "tabs-slow", tabLabels, throttle);
    const added = median(slow.work) - median(fast.work);
    if (!fast.isolated) blind.push(`${tag} perf: the page isn't cross-origin isolated, so timers are coarse`);
    if (!(added >= PLANT_WORK_MIN_MS)) blind.push(`${tag} perf: a ${PLANT_WORK_MS} ms busy-wait added ${added.toFixed(1)} ms of work`);
    console.log(`control  ${tag}  perf: a ${PLANT_WORK_MS} ms busy-wait added ${added.toFixed(1)} ms`);
    // The same wait on the radio twin's change event, which fires after the label's click: the window must reach it.
    const radioAdded =
      median((await workPerPress(browser, "tabs-radio-slow", tabLabels, throttle)).work) -
      median((await workPerPress(browser, "tabs-radio", tabLabels, throttle)).work);
    if (!(radioAdded >= PLANT_WORK_MIN_MS))
      blind.push(`${tag} perf: a ${PLANT_WORK_MS} ms busy-wait on the radio's change added ${radioAdded.toFixed(1)} ms of work`);
    console.log(`control  ${tag}  perf: a ${PLANT_WORK_MS} ms busy-wait on the radio's change added ${radioAdded.toFixed(1)} ms`);
    const twins: [string, string[]][] = [
      ["tabs-js", tabLabels],
      ["tabs-radio", tabLabels],
      ...ROW_COPIES.flatMap((k) =>
        ["js", "radio", "sibling", ...(values.fieldset ? ["sibling-fs"] : [])].map((t) => [`filter${k}-${t}`, filterLabels] as [string, string[]]),
      ),
      ...(values["skip-rows"]
        ? ["js", "radio", "sibling"].flatMap((t) => Object.keys(ROW_VARIANTS).map((v) => [`filter250-${t}-${v}`, filterLabels] as [string, string[]]))
        : []),
    ];
    for (const [name, labels] of twins) {
      const r = await workPerPress(browser, name, labels, throttle);
      const row = {
        engine: tag,
        twin: name,
        workP50: +median(r.work).toFixed(2),
        workP90: +quantile(r.work, 0.9).toFixed(2),
        presses: r.work.length,
        skip: r.skip,
        configRows: r.configRows,
      };
      console.log(
        `perf     ${tag}  ${name}: ${row.workP50} ms, p90 ${row.workP90}${r.skip !== "n/a" ? `, last row ${r.skip}` : ""}${r.configRows !== undefined ? `, config shows ${r.configRows} rows` : ""}`,
      );
      rows.push(row);
    }
  }
  return rows;
}

// ---- run --------------------------------------------------------------------

let code = 0;
try {
  if (measures.includes("bytes")) results.bytes = bytes();
  for (const name of engineNames) {
    const [type, options] = ENGINES[name];
    const browser = await type.launch({ ...options, headless: true });
    try {
      const engine = `${name} ${browser.version()}`;
      for (const m of measures) {
        if (m === "bytes") continue;
        const before = blind.length;
        const rows = m === "parity" ? await parity(browser, engine) : m === "behave" ? await behave(browser, engine) : await perf(browser, engine);
        if (blind.length > before) {
          for (const line of blind.slice(before)) console.error(`twin:bench is BLIND. ${line}`);
          code = 2;
        }
        results[m] = [...(results[m] ?? []), ...rows];
      }
    } finally {
      await browser.close();
    }
  }
  if (values.out) {
    mkdirSync(values.out, { recursive: true });
    for (const [m, rows] of Object.entries(results)) writeFileSync(join(values.out, `${m}.json`), `${JSON.stringify(rows, null, 2)}\n`);
  }
} finally {
  server.close();
}
process.exit(code);
