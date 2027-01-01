// ── /lens lazy ES module islands and modularized worker seams ───────────────
// Pins the four on-demand client islands extracted out of src/client/lens.ts
// (lens-panels, lens-readiness, lens-delta, lens-vs):
//   1. Each island is registered in tools/lib/client-assets.ts as a module
//      hashed strictly before lens.js (so lens.js's immutable /a/ copy covers
//      their hashed URLs).
//   2. Each island renders cleanly from a shared LensUiKit without touching
//      browser globals, escapes third-party strings, and preserves Delta's
//      stage-chaining and Readiness's level-note/not-applicable rules.
//   3. src/worker/lens.ts re-exports every modularized sibling seam cleanly.
import { assert, readFileSync, test } from "./contract-shared.ts";
import { esc } from "../../src/worker/lib/http.ts";
import { browserJavaScript } from "../lib/browser-source.ts";
import { CLIENT_ASSETS, hashOrder, loaderRewrites, minifiedScripts } from "../lib/client-assets.ts";
import { agentTrace, lensAI, lensDiscovery, lensFocus, lensStructured, lensTerms, machineBrief, webmcpSection } from "../../src/client/lens-panels.ts";
import { lensReadinessBody, readinessCopy } from "../../src/client/lens-readiness.ts";
import { deltaViewBody } from "../../src/client/lens-delta.ts";
import { renderVsHtml } from "../../src/client/lens-vs.ts";

const kit = {
  esc,
  bytes: (n: number | null | undefined) => (n == null ? "?" : `${n} B`),
  fmtTok: (n: number) => String(n),
  fmtUsd: (x: number) => `$${x.toFixed(4)}`,
  has: (o: unknown) => o !== null && typeof o === "object" && !Array.isArray(o) && Object.keys(o).length > 0,
  httpText: (s: number) => (s === 200 ? "OK" : String(s)),
  section: (title: string, badge: { text: string; kind?: string } | null, caption: string, inner: string) =>
    `<section><h2>${esc(title)}</h2>${badge ? `<span>${esc(badge.text)}</span>` : ""}<p>${esc(caption)}</p>${inner}</section>`,
  kvTable: (obj: Record<string, any>, order?: string[]) =>
    `<table>${(order ?? Object.keys(obj)).map((k) => `<tr><td>${esc(k)}</td><td>${esc(obj[k])}</td></tr>`).join("")}</table>`,
  tags: (arr: string[] | null | undefined) => (arr?.length ? arr.map((t) => `<span>${esc(t)}</span>`).join("") : "<div>none</div>"),
  pre: (text: string) => `<pre>${esc(text)}</pre>`,
  badge: (text: string, kind?: string, title?: string) => `<span class="lx-badge ${kind || ""}"${title ? ` title="${esc(title)}"` : ""}>${esc(text)}</span>`,
  briefTable: (rows: Array<[string, string, string, string]>) =>
    `<table>${rows.map((r) => `<tr><td>${esc(r[0])}</td><td>${esc(r[1])}</td><td>${esc(r[2])}</td></tr>`).join("")}</table>`,
  glossify: (escaped: string) => escaped,
  term: (_key: string, text: string) => esc(text),
};

test("every extracted ES module island is registered as a module and hashed before lens.js", () => {
  const order = hashOrder().map((a) => a.file);
  const lensAt = order.indexOf("lens.js");
  assert.ok(lensAt > 0, "lens.js must be in hashOrder()");
  const scripts = new Map(minifiedScripts().map((r) => [r.file, r]));
  for (const file of ["lens-panels.js", "lens-readiness.js", "lens-delta.js", "lens-vs.js"]) {
    const row = scripts.get(file);
    assert.ok(row, `${file} must be registered in CLIENT_ASSETS`);
    assert.equal(row.module, true, `${file} should ship as an ES module`);
    assert.ok(order.indexOf(file) < lensAt, `${file} must be hashed before lens.js`);
  }
});

test("lens.js prefetches every island in the shape the build rewrites, outside WebMCP wiring", () => {
  const client = readFileSync("./src/client/lens.ts", "utf8");
  const webmcp = client.indexOf("connectWebMcpImpl =");
  assert.ok(webmcp > 0, "the WebMCP wiring boundary is where this test reads it");
  for (const file of ["lens-panels.js", "lens-readiness.js", "lens-delta.js", "lens-vs.js"]) {
    const asset = CLIENT_ASSETS.find((a) => a.file === file);
    assert.ok(asset, `${file} is registered`);
    const fetchLoader = asset.load?.find((l) => l.via === "fetch");
    assert.ok(fetchLoader, `${file} declares a fetch loader, so the build rewrites its prefetch`);
    const [[pattern]] = loaderRewrites(asset, fetchLoader, `/a/${file}`);
    const at = client.search(pattern);
    assert.ok(at > 0, `lens.ts prefetches ${file} with a literal the build rewrites`);
    assert.ok(at < webmcp, `the ${file} prefetch runs before the WebMCP wiring`);
  }
  const erased = browserJavaScript(client, "lens.ts");
  assert.doesNotMatch(erased, /^\s*import\s+[^("']/m, "lens.js stays a 0-dependency leaf module so cold hydration is 1 RTT (no static import waterfall)");
});

test("lens-panels renders secondary tabs, machine briefing, and escapes hostile page strings", () => {
  const data = {
    url: "https://example.test/",
    finalUrl: "https://example.test/",
    status: 200,
    contentType: "text/html",
    fetchedBy: "AadharshBot",
    anatomy: { rawBytes: 1200, wordCount: 150, headings: [{ level: 1, text: "Hello" }], imgTotal: 1, imgNoAlt: 0 },
    structured: {
      title: "<script>alert(1)</script>",
      meta: { description: "<b>desc</b>" },
      og: { title: "OG Title", url: "https://example.test/" },
      jsonld: [{ valid: true, types: ["Article"], json: '{"@type":"Article"}' }],
      microdata: { itemtypes: [], props: [] },
      rdfa: { typeof: [], properties: [] },
      microformats: ["h-entry"],
    },
    ai: { markdown: "# Hello", directives: { namesAiCrawlers: true }, llmsTxtPresent: true },
    cost: {
      tokenizer: "chars/4",
      checked: "2026-08",
      rates: [{ model: "Sonnet", usdPerMtok: 3 }],
      tiers: [
        { key: "html", label: "Raw HTML", note: "full", chars: 1200, tokens: 400 },
        { key: "markdown", label: "Markdown", note: "clean", chars: 200, tokens: 50 },
      ],
    },
    terms: {
      path: "/",
      robotsPresent: true,
      robotsUnknown: false,
      spectrum: { tier: "open", reasons: ["No blocks"] },
      scoreboard: [{ ua: "GPTBot", owner: "OpenAI", kind: "train", note: "training", verdict: "allow", matchedUa: "*", rule: null }],
      signals: [],
      paid: { http402: false },
      enforcement: { status: 200, blocked: false, challenged: false },
      tdmrep: { present: false },
    },
    agent: {
      mcp: { verdict: "yes", detail: "answered" },
      nlweb: { verdict: "no", detail: "404" },
      webmcp: { found: false },
      agentCard: { present: false },
      mdNegotiation: { supported: true, contentType: "text/markdown" },
      openapi: { present: false },
      apiCatalog: { present: false },
      strategy: { verdict: "agent-native", action: ["MCP"], note: "Publishes MCP" },
    },
    discovery: {
      origin: "https://example.test",
      robotsTxt: { ok: true, status: 200, body: "User-agent: *" },
      sitemapXml: { ok: false, status: 404 },
      llmsTxt: { ok: true, status: 200, body: "# llms" },
      agentsMd: { present: false },
      feeds: [{ type: "application/rss+xml", href: "javascript:alert(1)" }],
    },
    readiness: { keyless: "security: []", field: { overall: 90 }, nextActions: [] },
  };
  const ctx = { data, lens: "structured", readerData: null, wireData: null, kit };
  const structured = lensStructured(ctx);
  assert.ok(structured.includes("&lt;b&gt;desc&lt;/b&gt;"), "meta description is escaped");
  assert.ok(!structured.includes("<script>alert(1)"), "script title is never raw HTML");
  assert.ok(lensAI(ctx).includes("Context economics"));
  assert.ok(lensTerms(ctx).includes("The bot scoreboard"));
  const disc = lensDiscovery(ctx);
  assert.ok(!disc.includes('href="javascript:alert(1)"'), "non-http feed href is never emitted as a link");
  assert.ok(agentTrace(ctx).includes("ACT: this site was built for agents"));
  assert.ok(machineBrief(ctx).includes("Machine briefing."));
  assert.ok(lensFocus(ctx).includes("Structured focus"));
  assert.ok(webmcpSection(ctx).includes("Tools the PAGE registers"));
});

test("lens-readiness renders composite, mirror, level note, and fix copy", () => {
  assert.equal(readinessCopy({ key: "robotsTxt", label: "robots.txt" }).label, "robots.txt");
  const html = lensReadinessBody({
    data: {
      url: "https://example.test/",
      structured: { jsonld: [] },
      agent: { strategy: { action: [] } },
      readiness: {
        overall: 50,
        level: 1,
        levelName: "Basic Web Presence",
        field: { overall: 80, components: [{ label: "Fetch", score: 100 }] },
        categories: [{ label: "Discoverability", passed: 1, total: 2, checkCount: 2, countInScore: true, score: 50 }],
        checks: {
          robotsTxt: { key: "robotsTxt", label: "robots.txt", status: "pass", detail: "ok", countInScore: true },
          oauthDiscovery: {
            key: "oauthDiscovery",
            label: "OAuth discovery",
            status: "neutral",
            notApplicable: true,
            detail: "not applicable",
            countInScore: true,
          },
        },
        nextActions: [],
        botViews: [],
      },
    },
    cloudflareData: { available: true, score: 60, level: 3, levelName: "Agent-Readable" },
    cloudflareBusy: false,
    readerData: { ok: true, recovery: { overall: 70, checks: [{ pass: true, label: "Title" }] } },
    readerBusy: false,
    levelWhy: '<div class="lx-level-note">held at Basic Web Presence</div>',
    projection: { score: 75, labels: ["Clean machine text"] },
    readinessStatus: (item: any) => (item.notApplicable ? { text: "n/a", kind: "off" } : { text: "pass", kind: "ok" }),
    kit,
  });
  assert.ok(html.includes("70/100"), "equal-thirds composite (60 + 80 + 70) / 3 = 70");
  assert.ok(html.includes("held at Basic Web Presence"), "levelNote renders inside mirror");
  assert.ok(html.includes("n/a"), "not-applicable check renders n/a chip");
});

test("lens-delta chains stages and lens-vs renders both columns with deferred state", () => {
  const lab = {
    data: {
      status: 200,
      anatomy: { wordCount: 200 },
      structured: { jsonld: [] },
      discovery: {},
      agent: { strategy: { action: [] } },
      readiness: { checks: {} },
      wire: { dictionary: { observed: true }, ech: { observed: false } },
    },
    counterfactuals: { markdown: false, semantic: true, contract: false, authority: false, receipt: false, dictionary: false, ech: false },
    kit,
  };
  const delta = deltaViewBody({ ...lab, published: () => "no" });
  assert.ok(delta.includes("reaches understand, stops at act"), "flipped semantic switch advances route to Act");
  const keyless = deltaViewBody({ ...lab, published: (key) => (key === "authority" ? "n/a" : "yes") });
  assert.ok(keyless.includes("reaches authorize, stops at confirm"), "a stage that doesn't apply doesn't break the chain");
  assert.ok(delta.includes("advertised"), "observed compression dictionary renders as advertised");

  const vs = renderVsHtml(
    {
      ok: true,
      left: {
        url: "https://a.test/",
        finalUrl: "https://a.test/",
        status: 200,
        readiness: 80,
        level: 3,
        levelName: "Agent-Readable",
        surfaces: { llms: true },
        doors: 2,
        bytes: 1000,
        wordCount: 100,
      },
      right: {
        url: "https://b.test/",
        finalUrl: "https://b.test/",
        status: 200,
        readiness: null,
        level: null,
        levelName: "discovery deferred",
        surfaces: null,
        doors: null,
        bytes: 2000,
        wordCount: 200,
        phases: { discovery: false, discoveryDeferred: true },
      },
      discovery: { left: "live", right: "deferred" },
    },
    {
      vsHost: (u: string) => new URL(u).hostname,
      vsLevelBadge: (s: any) => kit.badge("Level " + (s.level == null ? "?" : s.level), "", s.levelNote || ""),
      kit,
    },
  );
  assert.ok(vs.includes("a.test") && vs.includes("b.test"));
  assert.ok(vs.includes("deferred to stay under the subrequest cap"));
});

// lens.ts is one IIFE over the DOM, so this runs the island loaders lifted out
// of it, with import() and renderMachine() stubbed. renderMachine() draws the
// agent trace as the Machine view does.
test("a failed island import stops re-requesting until the visitor picks a view or tab", async () => {
  const client = readFileSync("./src/client/lens.ts", "utf8");
  const lift = (name: string) => {
    const found = client.match(new RegExp(`^  function ${name}\\([\\s\\S]*?\\n  \\}\\n`, "m"))?.[0];
    assert.ok(found, `${name}() is where this test reads it`);
    return found;
  };
  const loaders = client.match(/^ {2}function lazyScript[\s\S]*?(?=^ {2}const CHECKED_SWITCHES)/m)?.[0];
  assert.ok(loaders, "the island loaders are where this test reads them");
  const source = browserJavaScript(
    `var data = {}, lens = "anatomy", view = "machine", optIn = { reader: { script: {} }, wire: {} }, uiKit = {};
     function esc(s) { return s; }
     function renderMachine() { onRender(); panelPiece("agentTrace"); panelPiece("webmcpSection"); }
     ${loaders.replace(/\bimport\(/g, "fakeImport(")}
     ${lift("retryFailedIslands")}
     globalThis.__lensIslands = { panels, renderMachine, panelTab, retryFailedIslands };`,
    "islands.ts",
  );
  const requested: string[] = [];
  let renders = 0;
  let online = false;
  const fakeImport = async (path: string) => {
    requested.push(path);
    if (!online) throw new TypeError("Failed to fetch dynamically imported module");
    return { agentTrace: () => "trace", webmcpSection: () => "webmcp" };
  };
  const scope = globalThis as typeof globalThis & { __lensIslands?: any };
  // Past 20 renders the loop is proven; throwing ends it so a red run finishes.
  const onRender = () => {
    if (++renders > 20) throw new Error("render loop");
  };
  // oxlint-disable-next-line typescript/no-implied-eval -- runs this repo's own source
  new Function("fakeImport", "onRender", source)(fakeImport, onRender);
  const islands = scope.__lensIslands;
  delete scope.__lensIslands;

  islands.renderMachine();
  // ask() hands back the request already in flight, which settles after its own
  // redraw.
  let inFlight = islands.panels.ask();
  await inFlight;
  assert.deepEqual(requested, ["/lens-panels.js"], "one failure is one request");
  assert.equal(renders, 2, "the first render, then one to show the failure");
  assert.match(islands.panelTab("lensTerms", "Terms"), /Could not load Terms/);

  online = true;
  islands.retryFailedIslands();
  assert.match(islands.panelTab("lensTerms", "Terms"), /Loading Terms/);
  inFlight = islands.panels.ask();
  await inFlight;
  assert.deepEqual(requested, ["/lens-panels.js", "/lens-panels.js"], "picking a tab asks once more");

  const retry = lift("retryFailedIslands");
  for (const flag of ["panels.failed", "readinessView.failed", "deltaLab.failed", "optIn.reader.script.failed"])
    assert.ok(retry.includes(flag), `${flag} is cleared`);
  assert.match(lift("selectPane"), /^ {4}retryFailedIslands\(\);$/m, "picking a view or tab retries");
});

test("Back to another scan picks its view and tab before it scans, and keeps its switches", () => {
  const handler = readFileSync("./src/client/lens.ts", "utf8").match(/^ {2}window\.addEventListener\("popstate"[\s\S]*?^ {2}\}\);$/m)?.[0];
  assert.ok(handler, "the Back handler is where this test reads it");
  const goBack = (state: object, vsMode = false) =>
    // oxlint-disable-next-line typescript/no-implied-eval -- runs this repo's own source
    new Function(
      "state",
      "vsMode",
      browserJavaScript(
        `var calls = [], activeScan = null, counterfactuals = {}, data = { url: "https://b.test/" };
         var window = { addEventListener: (type, listener) => listener() }, urlInput = {}, humanBody = {}, statusBar = {}, IDLE_STATUS = "";
         var readUrlState = () => state, clearScanResults = () => calls.push(["clear"]), exitVs = () => calls.push(["exitVs"]);
         var selectPane = (view, lens, write) => calls.push(["selectPane", view, lens, write]);
         var run = (url) => calls.push(["run", url, data, counterfactuals]), runVs = (...args) => calls.push(["runVs", ...args]);
         ${handler}`,
        "back.ts",
      ) + "; return calls;",
    )(state, vsMode);

  const terms = { url: "https://a.test/", vs: "", view: "machine", lens: "terms", counterfactuals: { markdown: true } };
  assert.deepEqual(goBack(terms), [["clear"], ["selectPane", "machine", "terms", false], ["run", "https://a.test/", null, { markdown: true }]]);
  assert.deepEqual(goBack({ ...terms, url: "https://b.test/" }), [["selectPane", "machine", "terms", false]], "the scan on screen stays");
  assert.deepEqual(goBack({ ...terms, url: "" }, true), [["exitVs"], ["clear"], ["selectPane", "machine", "terms", false]], "a bare /lens scans nothing");
  assert.deepEqual(goBack({ ...terms, vs: "https://c.test/" }), [["runVs", "https://a.test/", "https://c.test/", false]]);
});

test("a copy button copies its own text, says so, and gets its name back after a second press", async () => {
  const handler = readFileSync("./src/client/lens.ts", "utf8").match(/^ {2}function copyTextFor[\s\S]*?(?=^ {2}function lensReadiness)/m)?.[0];
  assert.ok(handler, "the copy handler is where this test reads it");
  class Element {
    className: string;
    textContent: string;
    dataset: Record<string, string>;
    previousElementSibling = { textContent: "curl -sS 'https://x.test/mcp'" };
    constructor(className: string, label = "", dataset = {}) {
      this.className = className;
      this.textContent = label;
      this.dataset = dataset;
    }
    matches = (selector: string) => selector === "." + this.className;
    closest = (selector: string) => (selector.split(", ").some(this.matches) ? this : null);
  }
  const failed = [{}, { label: "llms.txt", fix: "Publish it" }, { label: "DNS", fix: "Sign it" }].map(
    (dataset) => new Element("lx-readiness-check", "", dataset),
  );
  let press = (_event: { target: unknown }) => {};
  const machineBody = {
    querySelectorAll: (selector: string) => failed.filter((row) => row.dataset.fix || !selector.endsWith("[data-fix]")),
    addEventListener: (_type: string, listener: typeof press) => void (press = listener),
  };
  const copied: string[] = [];
  let refuse = false;
  const clipboard = { writeText: async (text: string) => (refuse ? Promise.reject(new Error("denied")) : void copied.push(text)) };
  const timers: Array<() => void> = [];
  const status = { textContent: "" };
  const settled = () =>
    new Promise<void>((done) => {
      setImmediate(done);
    });
  // oxlint-disable-next-line typescript/no-implied-eval -- runs this repo's own source
  new Function("Element", "machineBody", "navigator", "setTimeout", "copyStatus", "data", browserJavaScript(handler, "copy.ts"))(
    Element,
    machineBody,
    { clipboard },
    (restore: () => void) => timers.push(restore),
    status,
    { url: "https://x.test/", finalUrl: "https://x.test/en" },
  );

  const fix = new Element("lx-copy-fix", "Copy fix", { fix: "Publish it" });
  press({ target: fix });
  await settled();
  assert.deepEqual([copied, fix.textContent, status.textContent], [["Publish it"], "Copied", "Copied"]);
  press({ target: fix });
  await settled();
  assert.equal(status.textContent, "Copied\u00A0", "the same words again, changed enough to be read out");
  for (const restore of timers.splice(0)) restore();
  assert.equal(fix.textContent, "Copy fix");

  copied.length = 0;
  press({ target: new Element("lx-copy-all", "Copy all fixes") });
  press({ target: new Element("lx-tool-copy", "Copy curl") });
  press({ target: new Element("lx-tab", "Terms") });
  assert.deepEqual(copied, ["Lens readiness fixes for https://x.test/en\n\n- llms.txt: Publish it\n- DNS: Sign it", "curl -sS 'https://x.test/mcp'"]);

  refuse = true;
  press({ target: fix });
  await settled();
  assert.deepEqual([fix.textContent, status.textContent], ["Copy failed", "Copy failed"]);
});
