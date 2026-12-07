// Playwright launch doctor: hold the workload fixed and change one launch
// setting per candidate.
//
//   bun run build
//   bun docs/experiments/dependency-doctor/playwright.ts        ROUNDS=12 by default
//
// Workload, shaped like the tools' own use: launch, then for each of PAGES a
// new context, goto against a static server of .build/public, wait for load,
// one viewport screenshot; then close. Timed in three parts (launch, pages,
// close), as the median of ROUNDS rounds in rotating order after one untimed
// warmup round. "baseline (repeat)" is the noise control.
// Oracle: a candidate must see the page the baseline sees. Per page, its
// screenshot hash is compared with the baseline's, and once per launch it
// reports the features the tools read: WebMCP, CSS anchor positioning, the UA.
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { chromium } from "playwright-core";
import type { LaunchOptions } from "playwright-core";
import { chromeChannel } from "../../../tools/lib/browser-channel.ts";

const ROOT = new URL("../../../.build/public/", import.meta.url).pathname;
const ROUNDS = Number(process.env.ROUNDS ?? 12);
const PAGES = ["/", "/about", "/garage", "/writing", "/photos"];
const CACHE = `${homedir()}/Library/Caches/ms-playwright`;
const SHELL = `${CACHE}/chromium_headless_shell-1254/chrome-headless-shell-mac-arm64/chrome-headless-shell`;
const TESTING = `${CACHE}/chromium-1254/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing`;

const server = Bun.serve({
  port: 0,
  fetch(request) {
    const path = decodeURIComponent(new URL(request.url).pathname);
    for (const candidate of [path, `${path}.html`, `${path}/index.html`]) {
      const file = `${ROOT}${candidate.replace(/^\//, "")}`;
      if (candidate !== "/" && existsSync(file) && !file.endsWith("/")) return new Response(Bun.file(file));
    }
    if (path === "/") return new Response(Bun.file(`${ROOT}index.html`));
    return new Response("not found", { status: 404 });
  },
});
const origin = `http://localhost:${server.port}`;

const chrome: LaunchOptions = { channel: chromeChannel(), headless: true };
const candidates: Record<string, LaunchOptions> = {
  "baseline: channel chrome": chrome,
  "baseline (repeat)": chrome,
  "headless shell 1254": { executablePath: SHELL, headless: true },
  "Chrome for Testing 1254": { executablePath: TESTING, headless: true },
  "chrome + --disable-gpu": { ...chrome, args: ["--disable-gpu"] },
  "chrome + --disable-extensions": { ...chrome, args: ["--disable-extensions", "--disable-component-update"] },
  "chrome + --headless=old": { ...chrome, args: ["--headless=old"] },
};
if (existsSync("/Applications/Google Chrome Canary.app")) candidates["channel chrome-canary"] = { channel: "chrome-canary", headless: true };

type Reading = { launch: number; pages: number; close: number; shots: string[]; probe: string };

const once = async (options: LaunchOptions): Promise<Reading> => {
  const started = performance.now();
  const browser = await chromium.launch(options);
  const launched = performance.now();
  const shots: string[] = [];
  let probe = "";
  for (const path of PAGES) {
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1 });
    const page = await context.newPage();
    await page.goto(`${origin}${path}`, { waitUntil: "load" });
    shots.push(
      createHash("sha256")
        .update(await page.screenshot({ animations: "disabled" }))
        .digest("hex")
        .slice(0, 12),
    );
    if (!probe) {
      probe = await page.evaluate(() =>
        JSON.stringify({
          version: navigator.userAgent.match(/Chrome\/([\d.]+)/)?.[1],
          headlessUA: navigator.userAgent.includes("HeadlessChrome"),
          webmcp: "modelContext" in navigator,
          anchor: CSS.supports("position-area: bottom"),
        }),
      );
    }
    await context.close();
  }
  const paged = performance.now();
  await browser.close();
  return { launch: launched - started, pages: paged - launched, close: performance.now() - paged, shots, probe };
};

const names = Object.keys(candidates);
const readings = new Map<string, Reading[]>(names.map((name) => [name, []]));
for (const name of names) await once(candidates[name]); // warmup: page cache, first-run profile work
for (let round = 0; round < ROUNDS; round++) {
  const shift = round % names.length;
  for (const name of [...names.slice(shift), ...names.slice(0, shift)]) readings.get(name)?.push(await once(candidates[name]));
}
await server.stop();

const median = (values: number[]) => values.toSorted((a, b) => a - b)[values.length >> 1];
const range = (values: number[]) => `${Math.min(...values).toFixed(0)}-${Math.max(...values).toFixed(0)}`;
const baseShots = readings.get("baseline: channel chrome")?.[0]?.shots ?? [];
console.log(`${PAGES.length} pages, ${ROUNDS} rounds; ms medians (min-max)`);
console.log(`${"candidate".padEnd(30)}${"launch".padStart(14)}${"5 pages".padStart(16)}${"close".padStart(12)}${"total".padStart(8)}  same shots  probe`);
for (const [name, list] of readings) {
  const launch = list.map((r) => r.launch);
  const pages = list.map((r) => r.pages);
  const close = list.map((r) => r.close);
  const total = median(list.map((r) => r.launch + r.pages + r.close));
  // A candidate whose shots vary between its own rounds is noisy, not different.
  const stable = list.every((r) => r.shots.join() === list[0].shots.join());
  const same = list[0].shots.filter((shot, index) => shot === baseShots[index]).length;
  console.log(
    `${name.padEnd(30)}${`${median(launch).toFixed(0)} (${range(launch)})`.padStart(14)}${`${median(pages).toFixed(0)} (${range(pages)})`.padStart(16)}${`${median(close).toFixed(0)} (${range(close)})`.padStart(12)}${total.toFixed(0).padStart(8)}  ${same}/${PAGES.length}${stable ? "" : " unstable"}  ${list[0].probe}`,
  );
}
// Keep the readings for the ledger, so a rerun can be compared row by row.
if (process.env.PLAYWRIGHT_DOCTOR_OUT) await Bun.write(process.env.PLAYWRIGHT_DOCTOR_OUT, JSON.stringify(Object.fromEntries(readings), null, 1));
