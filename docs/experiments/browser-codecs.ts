// Node 26 after bun run build. No external requests. Write JSON Lines to stdout.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, existsSync } from "node:fs";
import { createServer } from "node:http";
import { cpus } from "node:os";
import { chromium } from "playwright-core";
import { CODEC_PAIRS, PAGE_DICTIONARY } from "../../.build/src/worker/lib/shell-assets.ts";
import { deltaVariant, pageDeltaName, pageSlug } from "../../src/worker/lib/dictionary-names.ts";

const mode = process.argv[2] ?? "fetch";
const refine = process.argv.includes("--refine");
const placebo = process.argv.includes("--placebo");
const smoke = process.argv.includes("--smoke");
assert(["fetch", "nav"].includes(mode));
const root = ".build/public";
const read = (p: string) => readFileSync(root + p);
const dictionary = read(PAGE_DICTIONARY);
const hash = (b: Buffer) => createHash("sha256").update(b).digest();
assert.equal(dictionary.length, 32 * 1024);
assert.equal(hash(dictionary).toString("hex"), CODEC_PAIRS.tag);
const expected = ":" + hash(dictionary).toString("base64") + ":";
const pages = (mode === "fetch" ? ["/", "/garage", "/lens", "/reading", "/pixel-peeper"] : ["/", "/garage"]).map((path) => {
  assert(CODEC_PAIRS.paths.includes(path));
  const file = [path === "/" ? "/index.html" : path + ".html", path + "/index.html"].find((f) => existsSync(root + f));
  assert(file);
  const z = "/pd/" + pageDeltaName(pageSlug(file.slice(1)), CODEC_PAIRS.tag);
  return { path, raw: read(file), dcz: read(z), dcb: read(deltaVariant(z, "dcb")) };
});
const cpurates = smoke ? [1, 4] : [1, 2, 4];
const rates = placebo
  ? [20, 75, 0]
  : refine
    ? [40, 60, 75, 90, 120]
    : smoke
      ? [5, 200, 0]
      : mode === "fetch"
        ? [5, 20, 50, 100, 200, 400, 1000, 0]
        : [5, 50, 200, 0];
const n = placebo ? 32 : refine ? 64 : smoke ? 2 : mode === "fetch" ? 40 : 16;
let seed = Number(process.env.SEED ?? 179);
assert(Number.isSafeInteger(seed));
assert(Number(smoke) + Number(refine) + Number(placebo) <= 1 && (mode === "fetch" || !(refine || placebo)));
const initial = seed;
const random = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 4294967296;
function shuffle<T>(a: T[]) {
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}
const wait = new Int32Array(new SharedArrayBuffer(4));
const iso = { "cross-origin-opener-policy": "same-origin", "cross-origin-embedder-policy": "require-corp" };
let sent = 0;
const pacing = new Map<string, number>();
const server = createServer((req, res) => {
  assert(req.url);
  const url = new URL(req.url, "http://localhost");
  if (url.pathname === "/seed") {
    res.writeHead(200, { ...iso, "content-type": "text/html", link: "<" + PAGE_DICTIONARY + '>; rel="compression-dictionary"' });
    res.end("<title>Warm</title>");
    return;
  }
  if (url.pathname === PAGE_DICTIONARY) {
    res.writeHead(200, { "cache-control": "public, max-age=3600", "use-as-dictionary": 'match="/*", match-dest=("document" "")' });
    res.end(dictionary);
    return;
  }
  const p = pages.find((p) => p.path === url.pathname);
  const codec = url.searchParams.get("c"),
    speed = Number(url.searchParams.get("m")),
    id = url.searchParams.get("id");
  if (!p || !id || (speed !== 0 && !rates.includes(speed)) || (codec !== "dcb" && codec !== "dcz")) {
    res.writeHead(404);
    res.end();
    return;
  }
  assert.equal(req.headers["available-dictionary"], expected);
  for (const c of ["dcb", "dcz"])
    assert(
      req.headers["accept-encoding"]
        ?.split(",")
        .map((x) => x.trim())
        .includes(c),
    );
  const actual = placebo ? "dcz" : codec;
  const body = p[actual];
  req.socket.setNoDelay(true);
  res.writeHead(200, {
    ...iso,
    "content-length": body.length,
    "content-type": "text/html; charset=utf-8",
    "content-encoding": actual,
    "cache-control": "no-store",
    "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'",
  });
  res.flushHeaders();
  // Serialize the body in 1448-byte slices. Absolute deadlines prevent
  // cumulative timer drift and allow Chrome to decode while bytes arrive.
  const start = performance.now();
  if (speed) {
    for (let offset = 0; offset < body.length; offset += 1448) {
      const end = Math.min(offset + 1448, body.length);
      const target = start + (end * 0.008) / speed;
      const delay = target - performance.now();
      if (delay > 0.3) Atomics.wait(wait, 0, 0, delay - 0.2);
      while (performance.now() < target) {
        /* Spin for the final fraction of a millisecond. */
      }
      if (end === body.length) pacing.set(id, performance.now() - start);
      res.write(body.subarray(offset, end));
    }
    res.end();
  } else {
    pacing.set(id, 0);
    res.end(body);
  }
  sent++;
});
await new Promise<void>((resolve) => {
  server.listen(0, "127.0.0.1", resolve);
});
const addr = server.address();
assert(addr instanceof Object && "port" in addr);
const origin = "http://127.0.0.1:" + addr.port;
const browser = await chromium.launch({ channel: "chrome", headless: true });
function log(row: unknown) {
  console.log(JSON.stringify(row));
}
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  const cdp = await page.context().newCDPSession(page);
  log({ mode, placebo, refine, chrome: browser.version(), cpu: cpus()[0].model, seed: initial, n, rates, cpurates, tag: CODEC_PAIRS.tag });
  const ready = page.waitForResponse((r) => r.url() === origin + PAGE_DICTIONARY);
  await page.goto(origin + "/seed");
  await (await ready).finished();
  await page.waitForTimeout(350);
  assert(await page.evaluate(() => crossOriginIsolated));
  let seq = 0;
  const run = async (p: (typeof pages)[number], cpu: number, speed: number, c: "dcb" | "dcz", pair: number, first: boolean) => {
    const id = String(++seq),
      url = origin + p.path + "?m=" + speed + "&c=" + c + "&id=" + id;
    let timing;
    if (mode === "fetch") {
      const { digest, ...metrics } = await page.evaluate(async (url) => {
        performance.clearResourceTimings();
        const start = performance.now();
        const res = await fetch(url);
        if (!res.ok) throw new Error("Unexpected response " + res.status);
        const bytes = await res.arrayBuffer();
        const end = performance.now();
        const digest = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)))
          .map((x) => x.toString(16).padStart(2, "0"))
          .join("");
        const t = performance.getEntriesByName(url)[0];
        if (!(t instanceof PerformanceResourceTiming)) throw new Error("Missing PerformanceResourceTiming");
        return {
          digest,
          codec: res.headers.get("content-encoding"),
          encoded: t.encodedBodySize,
          decoded: bytes.byteLength,
          body: end - t.responseStart,
          total: end - start,
          wire: t.responseEnd - t.responseStart,
        };
      }, url);
      assert.equal(digest, hash(p.raw).toString("hex"));
      timing = metrics;
    } else {
      const res = await page.goto(url);
      assert(res?.ok());
      assert((await res.body()).equals(p.raw));
      const metrics = await page.evaluate(async () => {
        await new Promise<void>((resolve, reject) => {
          const timeout = setTimeout(() => reject(new Error("missing first contentful paint")), 2000);
          const observer = new PerformanceObserver((list) => {
            if (list.getEntriesByName("first-contentful-paint").length) {
              clearTimeout(timeout);
              observer.disconnect();
              resolve();
            }
          });
          observer.observe({ type: "paint", buffered: true });
        });
        const t = performance.getEntriesByType("navigation")[0];
        if (!(t instanceof PerformanceNavigationTiming)) throw new Error("Missing PerformanceNavigationTiming");
        return {
          encoded: t.encodedBodySize,
          decoded: t.decodedBodySize,
          body: t.domInteractive - t.responseStart,
          total: t.domInteractive,
          wire: t.responseEnd - t.responseStart,
          paint: performance.getEntriesByName("first-contentful-paint")[0]?.startTime ?? null,
        };
      });
      timing = { ...metrics, codec: res.headers()["content-encoding"] };
    }
    const expectedCoding = placebo ? "dcz" : c;
    assert.equal(timing.codec, expectedCoding);
    assert.equal(timing.encoded, p[expectedCoding].length);
    assert.equal(timing.decoded, p.raw.length);
    const paced = pacing.get(id);
    assert(paced !== undefined);
    pacing.delete(id);
    if (pair >= 0) log({ cpu, speed, path: p.path, pair, first, paced, arm: c, ...timing });
  };
  const blocks = smoke ? 1 : 4;
  for (let block = 0; block < blocks; block++)
    for (const cpu of shuffle([...cpurates])) {
      await cdp.send("Emulation.setCPUThrottlingRate", { rate: cpu });
      const probe = await page.evaluate(() => {
        let x = 1;
        const times = [];
        for (let k = 0; k < 6; k++) {
          const t = performance.now();
          for (let i = 0; i < 4000000; i++) x = (Math.imul(x, 1664525) + 1013904223) | 0;
          times.push(performance.now() - t);
        }
        return { x, times };
      });
      log({ block, cpu, probe });
      for (const c of ["dcb", "dcz"] as const) await run(pages[0], cpu, 0, c, -1, true);
      const jobs = [];
      for (const p of pages)
        for (const speed of rates) {
          const order = shuffle(Array.from({ length: n / blocks }, (_, i) => i % 2 === 0));
          for (const [i, b] of order.entries()) jobs.push({ p, speed, b, pair: (block * n) / blocks + i });
        }
      for (const { p, speed, b, pair } of shuffle(jobs)) {
        await run(p, cpu, speed, b ? "dcb" : "dcz", pair, true);
        await run(p, cpu, speed, b ? "dcz" : "dcb", pair, false);
      }
      console.error({ block, cpu, sent });
    }
  assert.equal(sent, seq);
} finally {
  await browser.close();
  server.close();
}
