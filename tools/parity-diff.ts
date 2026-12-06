#!/usr/bin/env bun
// parity-diff.ts: `bun run parity:diff <base-checkout>`. Whether a page still
// looks and behaves the same as it did in another checkout, read in Chromium,
// Firefox and WebKit.
//
//   bun run parity:diff ../base                          # every page that serves a different document
//   bun run parity:diff ../base --max-pages 4            # the first 4 of them, in manifest order
//   bun run parity:diff ../base --only /garage/dyno,/lwe/tee   # these pages, changed or not
//   bun run parity:diff ../base --only /access --engines webkit --shots .parity
//   bun run parity:diff ../base --only /writing --out parity.json
//   bun run parity:diff ../base --head ../pr --only /lens   # HEAD is another checkout
//
// Built for a change that claims to keep the UX: script swapped for HTML and
// CSS, a refactor, a minifier move. Per page and engine it reads:
//
//   load    screenshot pixels that differ between base and HEAD after load,
//           and whether the page's text (innerText) is the same.
//   clicks  each control the BASE page offers (button, summary, role=button,
//           a label for a radio or checkbox; up to 10, by visible text) is
//           pressed in turn on both sides, and the section around it is
//           screenshotted after each press. A control HEAD lacks is a finding.
//   bytes   what each side ships: document, script and stylesheet bytes on the
//           wire, and inline script length.
//   work    ms from a click's capture to the forced layout after its handlers,
//           per press. Timers are not cross-origin isolated, so Firefox and
//           WebKit read to 1 ms.
//
// Without --only, the pages read are the manifest pages whose served document
// differs between the two (lib/changed-pages.ts, which paint:diff shares), up
// to --max-pages; the rest are named and left unread.
//
// A reading where any request to the page's own Worker failed is an error, so
// an unstyled page is never compared. WebKit needs the CSP's
// upgrade-insecure-requests taken out over http (lib/loopback-csp.ts); before
// that, every WebKit reading here compared pages with no stylesheet.
//
// Every pixel reading is paired with base against base, a second load of the
// same checkout. A reading whose self-diff is not 0 is "noisy" and says
// nothing either way: a clock, a random pick or an animation on the page.
// /garage/html-over-js was measured with this on 2026-11-27, PR by PR, each
// against the branch it sat on.
//
// THE CONTROLS RUN EVERY TIME, before the sweep, on a fixture page served from
// HEAD on both sides: unplanted, nothing may differ; 0.3px of letter-spacing
// must change the load reading; a colour set by a click must change that
// click's reading and not the load one; a 20 ms busy-wait on click must add
// at least 18 ms of work; a refused stylesheet must read as an error. A
// control that misses exits 2 ("blind").
//
// Both checkouts must be installed and built (`bun install --frozen-lockfile
// && bun run build`); lib/workerd-boot.ts boots each one's own Worker in bare workerd.
import { chromium, firefox, webkit } from "playwright-core";
import type { Browser, BrowserContext, BrowserType, Page } from "playwright-core";
import { PNG } from "playwright-core/lib/utilsBundle";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { chromeChannel } from "./lib/browser-channel.ts";
import { comparePages } from "./lib/changed-pages.ts";
import { allowLoopbackAssets } from "./lib/loopback-csp.ts";
import { changedPixels, median } from "./lib/parity-diff.ts";
import type { PixelDiff } from "./lib/parity-diff.ts";
import { bootSite } from "./lib/workerd-boot.ts";

const root = fileURLToPath(new URL("..", import.meta.url));
const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    only: { type: "string" },
    "max-pages": { type: "string", default: "12" },
    head: { type: "string" },
    engines: { type: "string", default: "chromium,firefox,webkit" },
    out: { type: "string" },
    shots: { type: "string" },
  },
});
if (positionals.length !== 1) {
  console.error(
    "usage: bun run parity:diff <base-checkout> [--only /a,/b | --max-pages 12] [--head <checkout>] [--engines chromium,firefox,webkit] [--out rows.json] [--shots dir]",
  );
  process.exit(64);
}
const maxPages = Number(values["max-pages"]);
if (!Number.isInteger(maxPages) || maxPages < 1) throw new Error(`--max-pages: a whole number, got ${values["max-pages"]}`);
const baseDir = resolve(positionals[0]);
const headDir = values.head ? resolve(values.head) : root;
for (const dir of [baseDir, headDir])
  if (!existsSync(join(dir, "node_modules"))) throw new Error(`${dir}: no node_modules (run \`bun install --frozen-lockfile\` there)`);

const ENGINES: Record<string, [BrowserType, { channel?: string }]> = {
  chromium: [chromium, { channel: chromeChannel() }],
  firefox: [firefox, {}],
  webkit: [webkit, {}],
};
const engineNames = values.engines.split(",");
for (const name of engineNames) if (!(name in ENGINES)) throw new Error(`--engines: ${name} is not one of ${Object.keys(ENGINES).join(", ")}`);

const VIEWPORT = { width: 1280, height: 900 };
/** Long enough for an island's fetch and swap to land after load. */
const SETTLE_MS = 600;
/** After a press: the pick's transition, under reduced motion, and a repaint. */
const PRESS_SETTLE_MS = 350;
const MAX_CONTROLS = 10;
const CONTROL_PAGE = "/__parity-control";
const CONTROL_HTML =
  '<!doctype html><html lang="en"><head><meta charset="utf-8"><link rel="stylesheet" href="/luna.css"><title>Parity control</title></head>' +
  '<body><main><section><button type="button" id="b">Toggle</button><p id="o">off</p></section><p>Stable content</p></main>' +
  '<script>b.onclick = function () { o.textContent = o.textContent === "off" ? "on" : "off"; };</script></body></html>';
const PLANT_WORK_MS = 20;
/** The busy-wait, less a timer coarsened to 1 ms and a little slack. */
const PLANT_WORK_MIN_MS = 18;

/**
 * Work per press: a click's capture on window starts the clock, and its bubble
 * back to window forces layout and stops it. A radio's label dispatches a
 * second, synthetic click on its input; skipping inputs counts the press once.
 */
const WORK_PROBE = `window.__work = []; var __t0 = 0;
addEventListener("click", function (e) { if (e.target && e.target.tagName !== "INPUT") __t0 = performance.now(); }, true);
addEventListener("click", function (e) { var t = e.target; if (!t || t.tagName === "INPUT") return; document.body.offsetHeight; __work.push(performance.now() - __t0); });`;

/** Bytes a page ships, from its resource timing. */
const SHIPPED = `(() => {
  const res = performance.getEntriesByType("resource"), nav = performance.getEntriesByType("navigation")[0];
  const sum = (f) => res.filter(f).reduce((a, r) => a + (r.encodedBodySize || 0), 0);
  const inline = [...document.scripts].filter((s) => !s.src && (!s.type || s.type === "module" || s.type === "text/javascript"));
  return { doc: nav && nav.encodedBodySize > 0 ? nav.encodedBodySize : null, js: sum((r) => /\\.m?js(\\?|$)/.test(r.name)), css: sum((r) => /\\.css(\\?|$)/.test(r.name)), inlineJs: inline.reduce((a, s) => a + s.textContent.length, 0) };
})()`;

/** Where a page's controls are looked for, and what counts as one. A press looks up its text among these alone. */
const CONTENT = "main, #main, .content";
const CONTROL = "button, summary, [role=button], label";

/** The visible controls in the content area, by their text: what a reader can press. */
const CONTROLS = `(() => {
  const root = document.querySelector("${CONTENT}") || document.body;
  const toggles = "input[type=radio],input[type=checkbox]";
  const els = [...root.querySelectorAll("${CONTROL}")].filter((e) => {
    if (e.closest("[popover]:not(:popover-open), dialog:not([open])")) return false;
    if (e.tagName === "LABEL" && !e.querySelector(toggles) && !(e.htmlFor && document.getElementById(e.htmlFor)?.matches(toggles))) return false;
    const r = e.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  });
  const seen = new Set(), out = [];
  for (const e of els) {
    const t = (e.innerText || "").trim().replace(/\\s+/g, " ");
    if (t && t.length < 40 && !seen.has(t)) { seen.add(t); out.push(t); }
  }
  return out.slice(0, ${MAX_CONTROLS});
})()`;

type Plant = (ctx: BrowserContext) => Promise<unknown>;
/** doc is null where the browser reports no size: WebKit's documents, which lib/loopback-csp.ts re-serves. */
type Shipped = { doc: number | null; js: number; css: number; inlineJs: number };
/** A control the base page offers: read on both sides, unpressable on base (says nothing), or unpressable on HEAD (a finding). */
type Press =
  | { control: string; outcome: "read"; self: PixelDiff; diff: PixelDiff }
  | { control: string; outcome: "skipped"; why: string }
  | { control: string; outcome: "missing"; why: string };
type Reading = {
  engine: string;
  path: string;
  status: string;
  base?: Shipped;
  head?: Shipped;
  selfLoad?: PixelDiff;
  load?: PixelDiff;
  textSame?: boolean;
  presses: Press[];
  workBase: number[];
  workHead: number[];
  error?: string;
};

const decode = (png: Buffer) => PNG.sync.read(png);
const diff = (a: Buffer, b: Buffer) => changedPixels(decode(a), decode(b));
const zero = (d: PixelDiff | undefined) => d !== undefined && "changed" in d && d.changed === 0;
const show = (d: PixelDiff | undefined) => (d === undefined ? "?" : "changed" in d ? String(d.changed) : d.resized);
/** An error's first line, and Playwright's line naming what intercepted a click when there is one. */
const firstLine = (e: unknown) => {
  const lines = String(e instanceof Error ? e.message : e).split("\n");
  const blocker = lines.find((l) => l.includes("intercepts pointer events"))?.trim();
  return `${lines[0].slice(0, 120)}${blocker ? ` (${blocker.slice(0, 160)})` : ""}`;
};
/** Matches a control's whole text as CONTROLS collapsed it. */
const exactText = (text: string) => new RegExp(`^\\s*${text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replaceAll(" ", "\\s+")}\\s*$`);

async function open(browser: Browser, url: string, path: string, plant?: Plant) {
  const ctx = await browser.newContext({ viewport: VIEWPORT, deviceScaleFactor: 1, reducedMotion: "reduce", serviceWorkers: "block" });
  // A page reads only its own Worker, so a third-party embed can't differ between runs.
  await ctx.route(/^(?!http:\/\/(localhost|127\.0\.0\.1))/, (route) => route.abort());
  // Only WebKit needs it, and a re-served document reports no size, so the other engines keep their byte readings.
  if (browser.browserType().name() === "webkit") await allowLoopbackAssets(ctx, url);
  if (plant) await plant(ctx);
  const page = await ctx.newPage();
  // A request to the page's own Worker that fails leaves the page unstyled or unscripted, and the reading meaningless.
  // WebKit's upgrade rewrites http://127.0.0.1 to https before the request leaves, so the https twin is the Worker too.
  const origins = [url, url.replace(/^http:/, "https:")];
  const failed: string[] = [];
  // A request the browser cancelled itself (net::ERR_ABORTED, NS_BINDING_ABORTED, WebKit's "cancelled") isn't one the
  // page lost; Firefox cancels a superseded icons.svg fetch on hidden-flags (2026-11-28).
  page.on("requestfailed", (request) => {
    const why = request.failure()?.errorText ?? "failed";
    const origin = origins.find((o) => request.url().startsWith(o));
    if (origin && !/abort|cancel/i.test(why)) failed.push(`${request.url().slice(origin.length)} (${why})`);
  });
  await page.addInitScript(WORK_PROBE);
  const response = await page.goto(url + path, { waitUntil: "load", timeout: 30_000 });
  await page.waitForTimeout(SETTLE_MS);
  return { ctx, page, status: response?.status() ?? 0, failed };
}

/**
 * Presses the control and screenshots the section, figure or demo around it.
 * The control is looked up among CONTROL elements by its whole text, so a
 * glossary link with the same words isn't pressed instead. The section is found
 * before the press, because a page script may redraw the control itself.
 */
async function afterPress(page: Page, control: string): Promise<Buffer> {
  const content = (await page.locator(CONTENT).count()) ? page.locator(CONTENT).first() : page.locator("body");
  const el = await content
    .locator(CONTROL)
    .filter({ hasText: exactText(control), visible: true })
    .first()
    .elementHandle({ timeout: 3000 });
  const around = (
    await el.evaluateHandle((e) => e.closest("section, figure, .demo, fieldset, [class*=demo], [class*=bench], table, article, main") ?? document.body)
  ).asElement();
  if (!around) throw new Error(`no element around ${control}`);
  await el.click({ timeout: 3000 });
  await page.mouse.move(1, 1);
  await page.waitForTimeout(PRESS_SETTLE_MS);
  return around.screenshot({ timeout: 5000 });
}

async function save(engine: string, path: string, what: string, base: Buffer, head: Buffer) {
  if (!values.shots) return;
  mkdirSync(values.shots, { recursive: true });
  const stem = `${engine}-${path.replaceAll("/", "_")}-${what.replace(/[^a-z0-9]+/gi, "_")}`;
  writeFileSync(join(values.shots, `${stem}-base.png`), base);
  writeFileSync(join(values.shots, `${stem}-head.png`), head);
}

type Plants = { base?: Plant; head?: Plant };

/** One page in one engine: base twice (the self-diff) and HEAD once, pressed through the same controls. */
async function read(browser: Browser, engine: string, base: string, head: string, path: string, plants: Plants = {}): Promise<Reading> {
  const r: Reading = { engine, path, status: "", presses: [], workBase: [], workHead: [] };
  const opened: { ctx: BrowserContext }[] = [];
  try {
    const a = await open(browser, base, path, plants.base);
    opened.push(a);
    const a2 = await open(browser, base, path, plants.base);
    opened.push(a2);
    const b = await open(browser, head, path, plants.head);
    opened.push(b);
    r.status = `${a.status}/${b.status}`;
    const failed = [a, a2, b].flatMap((o) => o.failed);
    if (failed.length) throw new Error(`${failed.length} request(s) to the Worker failed, first ${failed[0]}`);
    r.base = await a.page.evaluate<Shipped>(SHIPPED);
    r.head = await b.page.evaluate<Shipped>(SHIPPED);
    const [sa, sa2, sb] = await Promise.all([a, a2, b].map((o) => o.page.screenshot({ fullPage: true })));
    r.selfLoad = diff(sa, sa2);
    r.load = diff(sa, sb);
    if (!zero(r.load)) await save(engine, path, "load", sa, sb);
    // Firefox and WebKit leave a skipped content-visibility:auto subtree out of
    // innerText, and the build folds long essays that way (prose-fold.ts), so a
    // change in which sections fold read as lost text. Unfold for the read only.
    const text = (p: Page) =>
      p.evaluate(() => {
        const unfold = document.createElement("style");
        unfold.textContent = "*{content-visibility:visible!important}";
        document.head.append(unfold);
        const read = document.body.innerText;
        unfold.remove();
        return read;
      });
    r.textSame = (await text(a.page)) === (await text(b.page));
    for (const control of await a.page.evaluate<string[]>(CONTROLS)) {
      let x: Buffer;
      let x2: Buffer;
      try {
        x = await afterPress(a.page, control);
        x2 = await afterPress(a2.page, control);
      } catch (e) {
        r.presses.push({ control, outcome: "skipped", why: firstLine(e) });
        continue;
      }
      let y: Buffer;
      try {
        y = await afterPress(b.page, control);
      } catch (e) {
        r.presses.push({ control, outcome: "missing", why: firstLine(e) });
        continue;
      }
      const press: Press = { control, outcome: "read", self: diff(x, x2), diff: diff(x, y) };
      if (!zero(press.diff)) await save(engine, path, control, x, y);
      r.presses.push(press);
    }
    r.workBase = await a.page.evaluate<number[]>("window.__work");
    r.workHead = await b.page.evaluate<number[]>("window.__work");
  } catch (e) {
    r.error = firstLine(e);
  } finally {
    for (const o of opened) await o.ctx.close();
  }
  return r;
}

/** What a press says about HEAD, or null when it says nothing. */
function pressFinding(p: Press): string | null {
  switch (p.outcome) {
    case "read":
      return zero(p.diff) ? null : `${p.control}: ${show(p.diff)} px`;
    case "missing":
      return `${p.control}: not pressable on HEAD`;
    case "skipped":
      return null;
    default: {
      const _exhaustive: never = p;
      return _exhaustive;
    }
  }
}

/** "same", "noisy", or what differs, with a count of the controls base itself couldn't press. */
function verdict(r: Reading): string {
  if (r.error) return `error: ${r.error}`;
  const noisy = !zero(r.selfLoad) || r.presses.some((p) => p.outcome === "read" && !zero(p.self));
  const differs = [
    ...(zero(r.load) ? [] : [`load ${show(r.load)} px`]),
    ...(r.textSame ? [] : ["text"]),
    ...r.presses.map(pressFinding).filter((f) => f !== null),
  ];
  const skipped = r.presses.filter((p) => p.outcome === "skipped").length;
  const note = skipped ? ` (${skipped} control(s) base couldn't press)` : "";
  if (differs.length === 0) return `${noisy ? "same, but base differs from itself" : "same"}${note}`;
  return `${noisy ? "noisy; " : ""}differs: ${differs.join(", ")}${note}`;
}

async function controls(browser: Browser, engine: string, head: string): Promise<string[]> {
  const fixture =
    (plant?: Plant): Plant =>
    async (ctx) => {
      await ctx.route(
        (url) => url.pathname === CONTROL_PAGE,
        (route) => route.fulfill({ contentType: "text/html", body: CONTROL_HTML }),
      );
      if (plant) await plant(ctx);
    };
  const spaced: Plant = (ctx) => ctx.addInitScript(() => addEventListener("DOMContentLoaded", () => (document.body.style.letterSpacing = "0.3px")));
  const tinted: Plant = (ctx) =>
    ctx.addInitScript(() => document.addEventListener("click", () => document.getElementById("o")?.style.setProperty("color", "rgb(200, 0, 0)")));
  const busy: Plant = (ctx) =>
    ctx.addInitScript(`document.addEventListener("click", function () { var end = performance.now() + ${PLANT_WORK_MS}; while (performance.now() < end); });`);
  // What the WebKit CSP upgrade did to every stylesheet before lib/loopback-csp.ts.
  const refused: Plant = (ctx) =>
    ctx.route(
      (url) => url.pathname.endsWith(".css"),
      (route) => route.abort(),
    );
  const blind: string[] = [];
  // Each case reads HEAD against itself; only the HEAD side carries the plant.
  const run = async (what: string, plant?: Plant) => {
    const r = await read(browser, engine, head, head, CONTROL_PAGE, { base: fixture(), head: fixture(plant) });
    console.log(`control  ${engine}  ${what}: ${verdict(r)}; work ${median(r.workBase).toFixed(1)} -> ${median(r.workHead).toFixed(1)} ms`);
    return r;
  };
  const clean = await run("nothing planted");
  if (verdict(clean) !== "same") blind.push(`nothing planted, and the fixture read ${verdict(clean)}`);
  const s = await run("0.3px letter-spacing", spaced);
  if (zero(s.load)) blind.push("0.3px of letter-spacing left the load reading at 0");
  const t = await run("a colour set on click", tinted);
  if (!zero(t.load)) blind.push(`a colour set on click changed the load reading (${show(t.load)} px)`);
  if (t.presses.every((p) => p.outcome !== "read" || zero(p.diff))) blind.push("a colour set on click left every press reading at 0");
  const w = await run(`a ${PLANT_WORK_MS} ms busy-wait on click`, busy);
  const added = median(w.workHead) - median(w.workBase);
  if (!(added >= PLANT_WORK_MIN_MS)) blind.push(`a ${PLANT_WORK_MS} ms busy-wait added ${added.toFixed(1)} ms of work`);
  const u = await run("the stylesheet refused", refused);
  if (!u.error) blind.push(`a refused stylesheet read as ${verdict(u)}, not as an error`);
  return blind;
}

const [base, head] = await Promise.all([bootSite({ root: baseDir, seed: false }), bootSite({ root: headDir, seed: false })]);
const readings: Reading[] = [];
let code = 0;
try {
  let paths: string[];
  if (values.only) {
    paths = values.only.split(",");
  } else {
    const { changed } = await comparePages(base.url, head.url, join(headDir, "config/site-manifest.json"));
    paths = changed.slice(0, maxPages);
    const left = changed.slice(maxPages);
    console.log(`parity:diff: ${changed.length} page(s) serve a different document; reading ${paths.join(", ") || "none"}`);
    if (left.length) console.log(`parity:diff: not read (--max-pages ${maxPages}): ${left.join(", ")}`);
  }
  for (const name of engineNames) {
    const [type, options] = ENGINES[name];
    const browser = await type.launch({ ...options, headless: true });
    try {
      const engine = `${name} ${browser.version()}`;
      const blind = await controls(browser, engine, head.url);
      if (blind.length) {
        for (const line of blind) console.error(`parity:diff is BLIND in ${engine}. ${line}`);
        code = 2;
        continue;
      }
      for (const path of paths) {
        const r = await read(browser, engine, base.url, head.url, path);
        readings.push(r);
        const ship = r.base && r.head ? `  doc ${r.base.doc ?? "?"} -> ${r.head.doc ?? "?"} B, inline js ${r.base.inlineJs} -> ${r.head.inlineJs}` : "";
        console.log(`${engine}  ${path}  ${r.status}  ${verdict(r)}${ship}`);
      }
    } finally {
      await browser.close();
    }
  }
  if (values.out) writeFileSync(values.out, `${JSON.stringify(readings, null, 2)}\n`);
} finally {
  await Promise.all([base, head].map((side) => side.stop()));
}
process.exit(code);
