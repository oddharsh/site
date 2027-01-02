#!/usr/bin/env bun
// check-browser.ts: `bun run browser:check`. What a visitor's browser sees on
// every page, read on every PR.
//
//   bun run browser:check                          # build, boot the site in bare workerd, sweep
//   bun run browser:check -- --base https://aadhar.sh   # sweep a deployment, with its real data
//   bun run browser:check -- --only /coffee,/lens       # some pages
//   bun run browser:check -- --viewport phone           # one viewport (CI runs each as its own job)
//   bun run browser:check -- --engine webkit --viewport phone   # the phone widths in the engine an iPhone runs (gotcha 109)
//   bun run browser:check -- --changed origin/main --sample 5   # pages the diff reaches, and 1 in 5 of the rest
//                                                  # (built and served beside origin/main when the map can't place a file)
//
// Seven readings per manifest surface, in Chrome (WebKit takes four; ENGINES says which and why):
//
//   scroll  the window's scroller and the document are no wider than their box
//           at 320, 360 and 390px (gotcha 97). A page that is, drags sideways.
//   cut     no button, link, input, label or summary ends past the right edge
//           at those widths where no sideways scroller reaches it. A clipping
//           ancestor hides that overhang from the scroll reading (gotcha 140).
//   shift   content does not move after it is painted: cumulative layout shift
//           at 1280px and at 390px, under 4x CPU throttle so a script that
//           runs after first paint is caught doing it (gotcha 98), and so is
//           a content-visibility placeholder drawn at its stand-in size (gotcha 103).
//   still   the shell is painted once: after the first frame nothing in
//           the taskbar, the desktop icons or the title bar changes its text,
//           class, style, picture or disabled state, and the page doesn't
//           scroll itself. RELOADED pages are then scrolled and reloaded, which
//           is where a saved position comes back (gotcha 148).
//   intl    nothing calls Intl before the reader acts. The first Intl object
//           in a renderer process loads ICU data, 8 to 17 ms of a landing view
//           and 30 to 53 ms throttled (gotcha 92).
//   error   no uncaught exception while the page loads.
//   csp     no Content-Security-Policy violation while the page loads. Chrome
//           reports one whenever a parser sets an inline event handler, even in
//           an inert document, so a demo that parses onerror= on load logs an
//           error on every visit (gotcha 99).
//
// Each was found by hand on 2026-11-10, a page at a time: six pages scrolling
// sideways, four shifting, nine paying for Intl. This is that crawl, kept, so
// the next one is found by the PR that causes it.
//
// config/browser-budget.json holds the exceptions, each with its reason. A
// page not named there gets SHIFT_MAX and no Intl. A budget entry the page no
// longer needs is reported too, so the file can only shrink.
//
// The local boot (lib/workerd-boot.ts) starts with empty KV, R2 and D1, so a
// data-backed page is measured in its fallback state here, except where
// lib/worst-case.ts seeds the widest text a stranger can hand it: the
// guestbook and Serendipity's events (gotcha 125). --base reads a deployment
// with its data, and is the reading to trust for the rest.
// The runner has Linux's fallback fonts, wider than Tahoma and Verdana, so a
// scroll pass is the conservative one.
//
// THE CONTROLS RUN EVERY TIME, before the sweep, on /search: a 600px block for
// scroll, a button in a clipped 480px grid item for cut (and one a scroller
// reaches, which cut must not count), a 300px block pushed in above the
// content for shift, a relabelled Run button and a scripted scroll for still, a number formatted for intl, a thrown error for error, an inline onclick for csp, and
// a report-only policy csp must hear and not count. A reading that misses its
// plant exits 2 ("blind") and nothing is reported as passing.
import { chromium, webkit } from "playwright-core";
import type { Browser, BrowserContext, Page, Request, Response } from "playwright-core";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { changedPages } from "./lib/browser-pages.ts";
import { chromeChannel } from "./lib/browser-channel.ts";
import type {} from "./photos/first-frame.ts";
import { allowLoopbackAssets } from "./lib/loopback-csp.ts";
import { inlineScriptsAgainstPolicy, overflows, unreachable } from "./lib/browser-readings.ts";
import { bootSite } from "./lib/workerd-boot.ts";
import { seedWorstCase } from "./lib/worst-case.ts";

const root = fileURLToPath(new URL("..", import.meta.url));
const { values } = parseArgs({
  options: {
    base: { type: "string" },
    only: { type: "string" },
    viewport: { type: "string" },
    changed: { type: "string" },
    sample: { type: "string" },
    engine: { type: "string" },
  },
});

/**
 * The engine that reads the pages. Chrome reads all seven. WebKit is what an
 * iPhone runs, in every browser on it, and it reads four: it has no
 * layout-shift entries (PerformanceObserver.supportedEntryTypes, WebKit 27.2),
 * it reports an inline handler's CSP violation only when the handler fires, and
 * it has no CDP to throttle the CPU through. It also ignores rel=expect, so it
 * may paint before the shell has parsed, and still is not its promise. A reading an engine can't take is
 * named in the run's last line and its control is not planted; it is never
 * counted as passing.
 */
const ENGINES = {
  chromium: {
    name: "Chrome",
    reads: ["scroll", "cut", "shift", "still", "intl", "error", "csp"],
    // Visitors' Chrome has WebMCP through aadhar.sh's origin trial token, which
    // no local address can use, so a local page would skip what it turns on.
    launch: () => chromium.launch({ channel: chromeChannel(), headless: true, args: ["--enable-features=WebMCP"] }),
  },
  webkit: { name: "WebKit", reads: ["scroll", "cut", "intl", "error"], launch: () => webkit.launch({ headless: true }) },
} satisfies Record<string, { name: string; reads: string[]; launch: () => Promise<Browser> }>;
const engineName = values.engine ?? "chromium";
const isEngine = (name: string): name is keyof typeof ENGINES => Object.hasOwn(ENGINES, name);
if (!isEngine(engineName)) throw new Error(`--engine takes ${Object.keys(ENGINES).join(" or ")}, got ${engineName}`);
const engine = ENGINES[engineName];
const reads = (reading: string) => engine.reads.includes(reading);

/**
 * What a --base run adds to Chrome's own user agent, so a deployment can tell
 * this check from a visitor. The visit counter reads "bot" in it and does not
 * advance (PEEK_UA in src/worker/counter.ts); a sweep with Chrome's bare string
 * counted as two visits to / a night. Everything else Chrome sends stays, so
 * the page served is the one a visitor gets. Unset on a local run.
 */
const OWN_UA = "aadhar-sh-browser-check/1.0 (+https://aadhar.sh/bot)";
let userAgent: string | undefined;

/** Phone widths, widest first: the page loads once at 390 and is narrowed. */
const WIDTHS = [390, 360, 320];
/**
 * Each viewport loads every page once, in its own context: the width its shift
 * is read at, and the widths its scroll reading narrows through. The two share
 * nothing, so CI runs each as its own job and a failure names its viewport.
 */
const VIEWPORTS = {
  desktop: { at: "1280px", widths: [], open: (b: Browser) => b.newContext({ viewport: { width: 1280, height: 800 }, serviceWorkers: "block", userAgent }) },
  phone: {
    at: `${WIDTHS[0]}px`,
    widths: WIDTHS,
    open: (b: Browser) => b.newContext({ viewport: { width: WIDTHS[0], height: 844 }, isMobile: true, hasTouch: true, serviceWorkers: "block", userAgent }),
  },
} satisfies Record<string, { at: string; widths: number[]; open: (b: Browser) => Promise<BrowserContext> }>;
type Viewport = keyof typeof VIEWPORTS;
const isViewport = (name: string): name is Viewport => Object.hasOwn(VIEWPORTS, name);
const NAMES = Object.keys(VIEWPORTS).filter(isViewport);
const viewports: Viewport[] = values.viewport === undefined ? NAMES : NAMES.filter((v) => v === values.viewport);
if (!viewports.length) throw new Error(`--viewport takes ${NAMES.join(" or ")}, got ${values.viewport}`);
/** A layout shift under this is a sub-pixel settle, not content moving. */
const SHIFT_MAX = 0.01;
/**
 * How long after load a reading watches at the least, for a timer that moves
 * content without a request. A fetch and its swap are waited for by settle(),
 * however long they take.
 */
const SETTLE_MS = 1500;
/** Waves of requests a page may start, each after the last went quiet, before it counts as never settling. */
const SETTLE_ROUNDS = 10;
/** How long one wave's requests may wait for their response headers. */
const REQUESTS_MS = 15_000;
/** Pages open at once. Three keeps a 4-core runner from starving the throttle. */
const PARALLEL = 3;
// /rn answers 302 to Spotify, so there is no page of ours to measure.
const OFFSITE = new Set(["/rn"]);

/** Pages also read after a scroll and a reload: one with islands, one with content-visibility folds. */
const RELOADED = new Set(["/", "/garage"]);

/**
 * How long the homepage's luna.css is held. It loads without blocking, over a
 * critical block kept by hand, and a local boot sends it ahead of first paint,
 * so a rule missing from that block never showed here. On 2027-01-02 one did in
 * paint:diff: the speaker drew its whole 752px sprite sheet until luna landed.
 */
const LUNA_HELD_MS = 400;

type Budget = { shift: Record<string, { max: number; why: string }>; intl: Record<string, string> };
const budget: Budget = JSON.parse(readFileSync(`${root}config/browser-budget.json`, "utf8"));
const manifest: { surfaces: { path: string }[] } = JSON.parse(readFileSync(`${root}config/site-manifest.json`, "utf8"));
const only = values.only?.split(",");
const every = manifest.surfaces.map((s) => s.path).filter((p) => !OFFSITE.has(p) && (!only || only.includes(p)));
const paths = values.changed === undefined ? every : await changedPages({ root, ref: values.changed, sample: values.sample, every, check: "browser" });

declare global {
  var __seen: { shift: number; moved: string[]; still: string[]; intl: string[]; csp: string[]; reported: number };
  var __flush: () => void;
}

/** Installed before any page script: counts layout shift, late shell changes and every Intl call. */
function instrument() {
  const seen: typeof globalThis.__seen = { shift: 0, moved: [], still: [], intl: [], csp: [], reported: 0 };
  globalThis.__seen = seen;
  // Only the enforced policy counts. Cloudflare's script monitor adds a
  // Content-Security-Policy-Report-Only header (script-src 'unsafe-inline',
  // connect-src 'none') to a sample of production responses, and Chrome fires
  // this event for it too: 6 of 48 phone loads on 2026-12-11, each a report on
  // our own nav.js or /mcp that blocked nothing. Issue 1971 was those reports.
  document.addEventListener(
    "securitypolicyviolation",
    (e) => {
      if (e.disposition === "enforce")
        seen.csp.push(`${e.violatedDirective} blocking ${e.blockedURI} at ${e.sourceFile.split("/").pop() || "(inline)"}:${e.lineNumber}:${e.columnNumber}`);
      else seen.reported++;
    },
    true,
  );
  const name = (node: Node | null) =>
    node instanceof Element ? node.tagName.toLowerCase() + (node.id ? `#${node.id}` : "") + (node.classList.length ? `.${node.classList[0]}` : "") : "?";
  // A layout-shift entry's value and sources are LayoutShift fields the DOM
  // typings don't declare, so they are read off the entry by name.
  const movedNodes = (entry: PerformanceEntry): (Node | null)[] => {
    const sources: unknown = Reflect.get(entry, "sources");
    if (!Array.isArray(sources)) return [];
    return sources.map((source) => {
      const node: unknown = source instanceof Object ? Reflect.get(source, "node") : null;
      return node instanceof Node ? node : null;
    });
  };
  const count = (entries: PerformanceEntryList) => {
    for (const entry of entries) {
      // No hadRecentInput skip: Chrome flags a shift within 500 ms of input,
      // and under isMobile it stamps an input at load, so a page that moves
      // right after load would read 0 on a phone (gotcha 102).
      const value = Number(Reflect.get(entry, "value"));
      seen.shift += value;
      if (value > 0.005) seen.moved.push(...movedNodes(entry).slice(0, 2).map(name));
    }
  };
  const shifts = new PerformanceObserver((list) => count(list.getEntries()));
  // An entry Chrome has recorded can still wait for its observer callback when
  // the page is read: under contention that task runs late. The reading takes
  // the queued records itself.
  globalThis.__flush = () => {
    count(shifts.takeRecords());
  };
  // Counted from the end of the first frame that holds the taskbar. First
  // contentful paint is the wrong line: throttled, a Mac reports it 30 to 70 ms
  // after that frame was built, and on 2027-01-02 it let Back dim 3 frames late.
  let framed = false;
  const frame = () => {
    if (document.getElementById("axp-taskbar")) setTimeout(() => (framed = true), 0);
    else requestAnimationFrame(frame);
  };
  requestAnimationFrame(frame);
  const late = (what: string) => {
    if (framed) seen.still.push(what);
  };
  const visit = performance.getEntriesByType("navigation")[0];
  const reloaded = visit instanceof PerformanceNavigationTiming && visit.type === "reload";
  new MutationObserver((records) => {
    for (const { target, type, attributeName, oldValue, removedNodes } of records) {
      if (!(target instanceof Element) || !target.closest("#axp-taskbar, #axp-icons, .title-bar")) continue;
      if (type === "attributes" && target.getAttribute(attributeName ?? "") === oldValue) continue;
      // The clock's own minute may turn while the page is open. Filling it in late counts.
      if (target.id === "axp-clock" && removedNodes.length) continue;
      // The agent icon waits for its tools on a tab's first page, and only there.
      if (target.id === "axp-webmcp" && !reloaded) continue;
      late(`${name(target)} changed its ${attributeName ?? "content"} after the first frame`);
    }
  }).observe(document, {
    subtree: true,
    childList: true,
    attributes: true,
    attributeOldValue: true,
    attributeFilter: ["class", "style", "src", "hidden", "disabled"],
  });
  document.addEventListener(
    "scroll",
    ({ target }) => late(`${target instanceof Element ? name(target) : "the document"} scrolled itself after the first frame`),
    true,
  );
  if (PerformanceObserver.supportedEntryTypes.includes("layout-shift")) shifts.observe({ type: "layout-shift", buffered: true });
  for (const key of ["DateTimeFormat", "NumberFormat", "Collator", "Segmenter", "PluralRules", "RelativeTimeFormat", "ListFormat", "DisplayNames"] as const) {
    const real = Intl[key];
    Object.defineProperty(Intl, key, {
      value: new Proxy(real, {
        construct: (target, args, self) => (seen.intl.push(`Intl.${key}`), Reflect.construct(target, args, self)),
        apply: (target, self, args) => (seen.intl.push(`Intl.${key}`), Reflect.apply(target, self, args)),
      }),
    });
  }
  const methods: [object, string][] = [
    [Date.prototype, "toLocaleDateString"],
    [Date.prototype, "toLocaleTimeString"],
    [Date.prototype, "toLocaleString"],
    [Number.prototype, "toLocaleString"],
    [String.prototype, "localeCompare"],
  ];
  for (const [proto, method] of methods) {
    const real: (...args: unknown[]) => unknown = Reflect.get(proto, method);
    Reflect.set(proto, method, function (this: unknown, ...args: unknown[]) {
      seen.intl.push(method);
      return real.apply(this, args);
    });
  }
}

type Reading = {
  status: number;
  shift: number;
  moved: string[];
  still: string[];
  intl: string[];
  csp: string[];
  /** Report-only violations, never failures: read only by the control that proves they are skipped. */
  reported: number;
  errors: string[];
  scroll: Record<number, string[]>;
  cut: Record<number, string[]>;
  styled: boolean;
  /** Read only when the load raised a csp violation: what the response carried, for the CSP line. */
  served: string | null;
};

/**
 * WebKit over plain http needs one directive taken out of each document's CSP
 * (lib/loopback-csp.ts has why). The control that checks /search's taskbar is
 * `position: fixed` is what proves a page was read styled.
 */
async function prepared(ctx: BrowserContext, base: string): Promise<BrowserContext> {
  if (engine !== ENGINES.webkit) return ctx;
  // An iPhone overlays its scrollbar and ignores ::-webkit-scrollbar. WebKit on
  // Linux honours luna.css's 16px one, which narrows the window's scroller from
  // 288px to 272px at 320px and reads 16px of overflow no phone has.
  await ctx.addInitScript(() => {
    addEventListener("DOMContentLoaded", () => {
      const style = document.createElement("style");
      style.textContent = "*::-webkit-scrollbar{width:0!important;height:0!important}";
      document.head.append(style);
    });
  });
  await allowLoopbackAssets(ctx, base);
  return ctx;
}

/**
 * One throttled load. `plant` runs in the page once it has loaded, before the
 * settle; with `click`, a real click follows it, so the plant can act inside
 * input Chrome counts. With `reload`, the page is scrolled and loaded again, and
 * the second load is the one read.
 */
async function load(ctx: BrowserContext, url: string, widths: number[], plant?: () => void | Promise<void>, click = false, reload = false): Promise<Reading> {
  const page = await ctx.newPage();
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(String(error).slice(0, 160)));
  const requests = { unanswered: new Set<Request>(), started: 0 };
  page.on("request", (request) => (requests.unanswered.add(request), requests.started++));
  page.on("response", (response) => requests.unanswered.delete(response.request()));
  page.on("requestfailed", (request) => requests.unanswered.delete(request));
  if (reads("shift")) {
    const cdp = await ctx.newCDPSession(page);
    await cdp.send("Emulation.setCPUThrottlingRate", { rate: 4 });
  }
  if (reads("shift") && !reload && new URL(url).pathname === "/")
    await page.route(/\/luna[^/]*\.css$/, async (route) => {
      await new Promise((done) => {
        setTimeout(done, LUNA_HELD_MS);
      });
      await route.continue();
    });
  await page.addInitScript(instrument);
  let response = await page.goto(url, { waitUntil: "load", timeout: 45_000 });
  if (reload) {
    await page.waitForTimeout(SETTLE_MS);
    const saved = await page.evaluate(async () => {
      const pane = window.axpShell?.scroller();
      if (!pane) return false;
      const ended = new Promise((done) => {
        pane.addEventListener("scrollend", done, { once: true });
      });
      pane.scrollTop = 400;
      await ended;
      return pane.scrollTop > 0;
    });
    if (!saved) errors.push("the page has no scroller to scroll before a reload");
    response = await page.reload({ waitUntil: "load", timeout: 45_000 });
    if (!(await page.evaluate(() => window.axpShell?.scroller()?.scrollTop))) errors.push("a reload lost the reader's place");
  }
  if (plant) await page.evaluate(plant);
  if (click) await page.mouse.click(1, 1);
  await page.waitForTimeout(SETTLE_MS);
  const unsettled = await settle(page, requests);
  if (unsettled) errors.push(unsettled);
  const seen = await page.evaluate(() => (globalThis.__flush(), globalThis.__seen));
  const styled = await page.evaluate(() => {
    const taskbar = document.getElementById("axp-taskbar");
    return !!taskbar && getComputedStyle(taskbar).position === "fixed";
  });
  const served = seen.csp.length && response ? await servedEvidence(response) : null;
  const scroll: Record<number, string[]> = {};
  const cut: Record<number, string[]> = {};
  for (const width of widths) {
    await page.setViewportSize({ width, height: 844 });
    scroll[width] = await overflows(page);
    cut[width] = await unreachable(page);
  }
  await page.close();
  return { status: response?.status() ?? 0, ...seen, errors, scroll, cut, styled, served };
}

/**
 * Waits until every request the page made has its response headers, its main
 * thread has gone idle without starting another, and two frames have passed,
 * so the layout of what the last task changed has been measured. Headers, not
 * the finished body: Chrome never finishes a body nobody reads, which is
 * /whoareyou's trace fetch on a 404 and every speculation-rules prefetch. A
 * body that comes in after its headers and gets read is not waited for; from
 * the local boot it arrives with them. On 2026-12-19 a CI controls run
 * filled /garage/round-trip's results 1466 to 2540 ms after navigation, up to
 * 780 ms of render after the last response, while a fixed 1500 ms after load
 * read 456 ms after the latest of them; a busier runner read before it
 * (gotcha 143).
 * Returns why the page never settled, or null.
 */
async function settle(page: Page, requests: { unanswered: Set<Request>; started: number }): Promise<string | null> {
  for (let round = 0; round < SETTLE_ROUNDS; round++) {
    const pending = [...requests.unanswered];
    const drained = Promise.all(pending.map((request) => request.response()));
    let timer: ReturnType<typeof setTimeout> | undefined;
    const expired = new Promise<"expired">((done) => {
      timer = setTimeout(() => done("expired"), REQUESTS_MS);
    });
    const outcome = await Promise.race([drained, expired]);
    clearTimeout(timer);
    if (outcome === "expired") return `never settled: no response after ${REQUESTS_MS} ms: ${pending.map((r) => r.url()).join(", ")}`.slice(0, 160);
    const started = requests.started;
    // Only an engine that reads shift waits for idle and frames: WebKit has
    // no layout-shift entries to measure.
    if (reads("shift"))
      await page.evaluate(
        () =>
          new Promise<void>((done) => {
            requestIdleCallback(() => requestAnimationFrame(() => requestAnimationFrame(() => done())));
          }),
      );
    if (requests.started === started && !requests.unanswered.size) return null;
  }
  return `never settled: the page kept starting requests through ${SETTLE_ROUNDS} quiet rounds`;
}

/** The cache and encoding headers, and each inline script checked against the policy that came with it. */
async function servedEvidence(response: Response): Promise<string> {
  const headers = await response.allHeaders();
  const scripts = inlineScriptsAgainstPolicy(headers["content-security-policy"] ?? "", await response.text());
  const pick = ["cf-cache-status", "age", "content-encoding", "cf-ray"].map((h) => `${h}=${headers[h] ?? "-"}`).join(" ");
  return `${pick}; inline: ${scripts.join(", ") || "none"}`;
}

/**
 * A shift over the limit is read a second time and judged on the lower reading.
 * With three pages loading at once a paint can land early: /garage/pretext read
 * 0.056 in one sweep and 0.005 in each of 6 loads alone (2026-11-10). A script
 * that moves content after paint does it on every load, so it still fails.
 */
async function confirmed(ctx: BrowserContext, url: string, widths: number[], max: number): Promise<Reading> {
  const first = await load(ctx, url, widths);
  if (first.shift <= max) return first;
  const second = await load(ctx, url, widths);
  return second.shift < first.shift
    ? {
        ...second,
        errors: [...first.errors, ...second.errors],
        still: [...first.still, ...second.still],
        intl: [...first.intl, ...second.intl],
        csp: [...first.csp, ...second.csp],
        served: second.served ?? first.served,
      }
    : first;
}

/**
 * Every viewport this run reads gets its plants, so no reading is trusted that
 * a plant didn't prove. Each entry of `plants` is its own load of /search and
 * shares nothing with the next, so PARALLEL of them are read at once. One that
 * misses beside others is read again alone and judged on that, as a shift is
 * in the sweep: a busy machine can move a reading, and a broken one misses
 * alone too.
 */
async function controls(browser: Browser, base: string) {
  const url = `${base}/search`;
  const plants: ((blind: string[]) => Promise<void>)[] = [];
  const contexts: BrowserContext[] = [];
  for (const v of viewports) {
    const { at, widths, open } = VIEWPORTS[v];
    const ctx = await prepared(await open(browser), base);
    contexts.push(ctx);
    plants.push(async (blind) => {
      const clean = await load(ctx, url, []);
      if (!clean.styled)
        blind.push(`the control page /search is unstyled in ${engine.name} at ${at}: its taskbar is not position: fixed, so no page was read as it ships`);
      if (clean.shift > SHIFT_MAX || (reads("still") && clean.still.length) || clean.intl.length || clean.csp.length || clean.errors.length)
        blind.push(`the control page /search is not clean itself at ${at}: ${JSON.stringify(clean)}`);
    });
    // Pushed in by the click's own pointerdown, so Chrome flags the shift
    // hadRecentInput on every run. A timer 300 ms after load landed on either
    // side of the 500 ms window under CI load (gotchas 102 and 143).
    if (reads("shift"))
      plants.push(async (blind) => {
        const shifted = await load(
          ctx,
          url,
          [],
          () => {
            const block = () => document.querySelector("main")?.insertAdjacentHTML("afterbegin", '<div style="height:300px"></div>');
            addEventListener("pointerdown", block, { once: true, capture: true });
            addEventListener("click", (e) => e.preventDefault(), { once: true, capture: true });
          },
          true,
        );
        if (shifted.shift <= SHIFT_MAX) blind.push(`shift: a 300px block pushed in above /search's content read ${shifted.shift} at ${at}`);
      });
    if (reads("still"))
      plants.push(async (blind) => {
        const { still } = await load(ctx, url, [], async () => {
          // Load can fire before the first paint, and a change made then is in it.
          await new Promise<void>((painted) => {
            new PerformanceObserver((list) => {
              if (list.getEntriesByName("first-contentful-paint").length) painted();
            }).observe({ type: "paint", buffered: true });
          });
          const label = document.querySelector("#axp-start .axp-kbd");
          if (label) label.textContent = "planted";
          const main = document.querySelector("main");
          main?.insertAdjacentHTML("beforeend", '<div style="height:3000px"></div>');
          if (main) main.scrollTop = 50;
        });
        for (const what of ["axp-kbd changed its content", "scrolled itself"])
          if (!still.some((line) => line.includes(what))) blind.push(`still: "${what}" planted on /search went unreported at ${at}`);
      });
    // Four plants in one load: each is read by a name no other one makes.
    plants.push(async (blind) => {
      const four = await load(ctx, url, [], () => {
        (1234).toLocaleString();
        new Intl.DateTimeFormat("en-US");
        setTimeout(() => {
          throw new Error("planted");
        }, 0);
        document.querySelector("main")?.insertAdjacentHTML("beforeend", '<b onclick="void 0"></b>');
      });
      if (!four.intl.includes("toLocaleString")) blind.push(`intl: a number formatted on /search went uncounted at ${at}`);
      if (!four.intl.includes("Intl.DateTimeFormat")) blind.push(`intl: an Intl.DateTimeFormat built on /search went uncounted at ${at}`);
      if (!four.errors.some((e) => e.includes("planted"))) blind.push(`error: an exception thrown on /search went unreported at ${at}`);
      if (reads("csp") && !four.csp.some((s) => s.startsWith("script-src-attr")))
        blind.push(`csp: an inline onclick parsed into /search went unreported at ${at}`);
    });
    if (reads("csp")) {
      // The negative half: /search served with a report-only policy that
      // refuses every script, the shape Cloudflare's script monitor adds. Its
      // reports must reach the page (reported) and stay out of the csp reading.
      // In its own context, since the route would hand the policy to every
      // other load of /search in this one.
      plants.push(async (blind) => {
        const monitoredCtx = await prepared(await open(browser), base);
        await monitoredCtx.route(url, async (route) => {
          const response = await route.fetch();
          await route.fulfill({ response, headers: { ...response.headers(), "content-security-policy-report-only": "script-src 'none'; connect-src 'none'" } });
        });
        const monitored = await load(monitoredCtx, url, []);
        await monitoredCtx.close();
        if (!monitored.reported) blind.push(`csp: a report-only policy planted on /search raised no report at ${at}, so its skip went untested`);
        if (monitored.csp.length) blind.push(`csp: a report-only policy planted on /search was counted as a failure at ${at}: ${monitored.csp.join("; ")}`);
      });
    }
    if (widths.length) {
      plants.push(async (blind) => {
        const widened = await load(ctx, url, widths, () => {
          document.querySelector("main")?.insertAdjacentHTML("beforeend", '<div id="planted" style="width:600px;height:1px"></div>');
        });
        for (const width of widths) {
          if (!widened.scroll[width]?.some((line) => line.includes("div#planted")))
            blind.push(`scroll: a 600px block planted in /search went unreported at ${width}px`);
        }
      });
      // /garage/html-over-js before #1901: a grid item grown to 480px by its
      // content, inside a content-visibility section that clips it.
      plants.push(async (blind) => {
        const clipped = await load(ctx, url, widths, () => {
          document
            .querySelector("main")
            ?.insertAdjacentHTML(
              "beforeend",
              '<section style="content-visibility:auto"><div style="display:grid"><div><div style="min-width:480px"><button id="planted-cut" style="margin-left:400px">x</button></div></div></div></section>' +
                '<div style="overflow-x:auto"><div style="width:480px"><button id="planted-reached" style="margin-left:400px">x</button></div></div>',
            );
        });
        for (const width of widths) {
          const cut = clipped.cut[width] ?? [];
          if (!cut.some((line) => line.includes("button#planted-cut")))
            blind.push(`cut: a button in a clipped 480px grid item on /search went unreported at ${width}px`);
          const others = cut.filter((line) => !line.includes("button#planted-cut"));
          if (others.length) blind.push(`cut: /search reads controls cut off that are not, at ${width}px: ${others.join("; ")}`);
          if (clipped.scroll[width]?.length)
            blind.push(`scroll: the clipped grid item planted for cut was read as scroll at ${width}px: ${clipped.scroll[width].join("; ")}`);
        }
        if (clipped.shift > SHIFT_MAX || clipped.intl.length || clipped.csp.length || clipped.errors.length)
          blind.push(`the plant for cut tripped another reading at ${at}: ${JSON.stringify(clipped)}`);
      });
    }
  }
  const queue = [...plants];
  const missed: typeof plants = [];
  const lane = async () => {
    for (let plant = queue.shift(); plant; plant = queue.shift()) {
      const beside: string[] = [];
      await plant(beside);
      if (beside.length) missed.push(plant);
    }
  };
  await Promise.all(Array.from({ length: PARALLEL }, lane));
  const blind: string[] = [];
  for (const plant of missed) await plant(blind);
  await Promise.all(contexts.map((ctx) => ctx.close()));
  return blind;
}

async function sweep(browser: Browser, base: string, swept: string[], borrows: Map<string, string>) {
  const legs = await Promise.all(viewports.map(async (v) => ({ ...VIEWPORTS[v], ctx: await prepared(await VIEWPORTS[v].open(browser), base) })));
  const failures: string[] = [];
  const stale: string[] = [];
  const notes: string[] = [];
  const served: string[] = [];
  const suspects: { path: string; leg: (typeof legs)[number]; max: number; under: number }[] = [];
  const queue = [...swept];
  const worker = async () => {
    for (let path = queue.shift(); path !== undefined; path = queue.shift()) {
      const key = borrows.get(path) ?? path;
      const max = budget.shift[key]?.max ?? SHIFT_MAX;
      const readings: { at: string; r: Reading }[] = [];
      for (const leg of legs) readings.push({ at: leg.at, r: await confirmed(leg.ctx, base + path, leg.widths, max) });
      if (reads("still") && RELOADED.has(path))
        for (const leg of legs) readings.push({ at: `${leg.at} on a reload`, r: await load(leg.ctx, base + path, [], undefined, false, true) });
      const fail = (kind: string, detail: string) => failures.push(`FAIL  ${kind.padEnd(6)} ${path}  ${detail}`);
      const every = (pick: (r: Reading) => string[]) => [...new Set(readings.flatMap(({ r }) => pick(r)))];
      for (const status of new Set(readings.map(({ r }) => r.status))) if (status < 200 || status > 299) fail("status", `answered ${status}`);
      readings.forEach(({ r }, i) => {
        if (r.shift > max) suspects.push({ path, leg: legs[i % legs.length], max, under: r.shift });
      });
      if (reads("still")) for (const { at, r } of readings) for (const change of new Set(r.still)) fail("still", `${at}: ${change}`);
      const calls = every((r) => r.intl);
      if (calls.length && !budget.intl[key]) fail("intl", `${calls.join(", ")} before the reader acts`);
      for (const error of every((r) => r.errors)) fail("error", error);
      for (const violation of every((r) => r.csp)) fail("csp", violation);
      for (const { at, r } of readings) if (r.served) served.push(`CSP   ${path}  at ${at}: ${r.served}`);
      for (const { r } of readings) for (const [width, lines] of Object.entries(r.scroll)) for (const line of lines) fail("scroll", `${width}px: ${line}`);
      for (const { r } of readings) for (const [width, lines] of Object.entries(r.cut)) for (const line of lines) fail("cut", `${width}px: ${line}`);
      // A budget the page no longer needs. Only a local sweep says so: a
      // deployment's data can make a page quieter than the fallback state.
      // Stale means under HALF the limit, so a page that sits on the line
      // (/lens/census reads 0.011 against 0.01) cannot flap between failing
      // and stale. The first CI run read /access 0.000 where 4 of 9 loads
      // here read 0.021, and called its budget stale: a page whose shift
      // depends on the machine gets fixed, never budgeted.
      //
      // A budget covers every viewport, so only a run that read them all can
      // call one unneeded: the desktop job alone would retire a budget the
      // phone load still spends. CI's split jobs never judge; a local
      // `bun run browser:check` does.
      if (!values.base && viewports.length === NAMES.length && engine === ENGINES.chromium && key === path) {
        const allowed = budget.shift[path];
        const worst = Math.max(...readings.map(({ r }) => r.shift));
        if (allowed && worst <= SHIFT_MAX / 2) stale.push(`${path} holds a shift budget of ${allowed.max} and read ${worst.toFixed(3)}`);
        if (budget.intl[path] && !calls.length) stale.push(`${path} holds an intl exception and called none`);
      }
    }
  };
  await Promise.all(Array.from({ length: PARALLEL }, worker));
  // A shift over its limit has to repeat with the page read ALONE before it
  // fails. Two readings side by side were not enough: a production sweep on
  // 2026-11-20 read /coffee 0.014 twice with three pages loading at once, and
  // 0.000 in each of three runs on its own. A shift that needs the runner to be
  // busy can't be reproduced by whoever is handed the failure, so it is printed
  // as a NOTE and does not fail the run.
  for (const { path, leg, max, under } of suspects) {
    const alone = await load(leg.ctx, base + path, []);
    if (alone.shift > max) {
      const moved = [...new Set(alone.moved)].slice(0, 4).join(", ") || "no source named";
      failures.push(`FAIL  ${"shift".padEnd(6)} ${path}  ${alone.shift.toFixed(3)} at ${leg.at}, over ${max}: ${moved}`);
    } else notes.push(`${path} read ${under.toFixed(3)} at ${leg.at} beside other loads and ${alone.shift.toFixed(3)} alone`);
  }
  await Promise.all(legs.map((leg) => leg.ctx.close()));
  return { failures: failures.sort(), stale: stale.sort(), notes: notes.sort(), served: served.sort() };
}

async function run(base: string, borrows = new Map<string, string>()) {
  const swept = [...paths, ...borrows.keys()];
  const browser = await engine.launch();
  try {
    if (values.base) {
      const probe = await browser.newPage();
      userAgent = `${await probe.evaluate(() => navigator.userAgent)} ${OWN_UA}`;
      await probe.close();
    }
    const blind = await controls(browser, base);
    if (blind.length) {
      for (const line of blind) console.error(`browser:check is BLIND. ${line}`);
      return 2;
    }
    const { failures, stale, notes, served } = await sweep(browser, base, swept, borrows);
    for (const line of failures) console.log(line);
    for (const line of served) console.log(line);
    for (const line of notes) console.log(`NOTE  shift  ${line}`);
    for (const line of stale) console.log(`STALE ${line}: drop it from config/browser-budget.json`);
    const unread = ENGINES.chromium.reads.filter((r) => !reads(r));
    console.log(
      `browser:check: ${swept.length} pages at ${viewports.join(" and ")} in ${engine.name} against ${values.base ?? "the local build"}, ${failures.length} failure(s), ${stale.length} stale budget(s); every planted control was caught${unread.length ? `. NOT READ in ${engine.name}: ${unread.join(", ")}` : ""}.`,
    );
    return failures.length || stale.length ? 1 : 0;
  } finally {
    await browser.close();
  }
}

let code = 1;
if (values.base) {
  code = await run(values.base.replace(/\/$/, ""));
} else {
  const site = await bootSite({ seed: true });
  try {
    // Seeded before the controls, so no load reads an empty table. Its event
    // pages join the sweep only when /serendipity itself is in it, and run
    // the same script, so they hold its budget; only /serendipity judges it stale.
    const events = await seedWorstCase(site);
    code = await run(site.url, new Map(paths.includes("/serendipity") ? events.map((e) => [e, "/serendipity"]) : []));
  } finally {
    await site.stop();
  }
}

process.exit(code);
