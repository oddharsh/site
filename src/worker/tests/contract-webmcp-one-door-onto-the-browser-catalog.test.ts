// ── WebMCP: one door onto the browser-local catalog ─────────────────────────
//
// The browser's tool catalog is SHARED and APPEND-ONLY. Chrome rejects a
// duplicate name, offers no unregisterTool, and ignores an AbortSignal, so a
// name is claimed once per document and a second claim is simply dropped.
// Measured on Chrome 152, 2026-08-25.
//
// That makes two mistakes silent rather than loud, and this file exists for
// both. A page tool named after a /mcp tool never registers, and nothing says
// so. A module that reaches document.modelContext directly skips the annotation
// channel and the consent gate, and the tool still works, which is the worst
// possible outcome for a safety layer.
import { assert, readFileSync, test } from "../../../tools/tests/contract-shared.ts";
import { readdirSync } from "node:fs";
import { minifiedScripts } from "../../../tools/lib/client-assets.ts";
import { routeFetch } from "../../../tools/lib/fetch-routes.ts";
import { lensPageToolNames } from "../../../tools/lib/webmcp-catalog.ts";
import { MCP_TOOLS as SITE_MCP_TOOLS, handleSiteMcp } from "../mcp.ts";

const LENS = readFileSync("./src/client/lens.ts", "utf8");
const LENS_BOOT = readFileSync("./src/client/lens-boot.ts", "utf8");
const LENS_WEBMCP = readFileSync("./src/client/lens-webmcp.ts", "utf8");
const WEBMCP = readFileSync("./src/client/webmcp.ts", "utf8");
const NAV = readFileSync("./src/client/nav.ts", "utf8");
const TRAY = readFileSync("./src/client/nav-tray.ts", "utf8");
const SHELL = readFileSync("./tools/photos/shell-data.ts", "utf8");
const CHROME = readFileSync("./src/worker/lib/desktop.ts", "utf8");

// The page tools are declared in one array literal in the lightweight registrar.
// lensPageToolNames() reads only that array, so a `name:` in some unrelated
// object cannot inflate the count and hide a collision. tools/webmcp-catalog.ts
// reads the same list to check the LIVE catalog, which this file can't see.
const pageToolNames = () => lensPageToolNames(LENS_WEBMCP);

test("no Lens page tool is named after a tool /mcp already serves", () => {
  const page = pageToolNames();
  // The whole served catalog. DATA_TOOLS is only 10 of the 25 names /mcp
  // answers with, so checking against it would miss a collision with any of
  // the terminal or hosted tools mcp.ts composes on top.
  const server = SITE_MCP_TOOLS.map((t) => t.name);
  // FLOORS. A scanner that matches nothing otherwise reports a clean pass, which
  // is the failure mode every scanner in this repo has had at least once.
  assert.ok(page.length >= 6, `expected at least 6 page tools, found ${page.length}`);
  assert.ok(server.length >= 20, `expected at least 20 server tools, found ${server.length}`);
  const clash = page.filter((name) => server.includes(name));
  assert.deepEqual(clash, [], `these page tools share a name with a /mcp tool, so the browser will reject them and say nothing: ${clash.join(", ")}`);
});

test("every Lens page tool states its own safety, rather than inheriting a default", () => {
  const start = LENS_WEBMCP.indexOf("const defs = [");
  const end = LENS_WEBMCP.indexOf("\n  ];", start);
  const body = LENS_WEBMCP.slice(start, end);
  const count = pageToolNames().length;
  // `writes` is what arms the consent dialog and `annotations` is what feeds the
  // description's safety line. Defaulting either one is how a tool that changes
  // something ends up describing itself as read-only.
  assert.equal((body.match(/^\s+writes:\s/gm) || []).length, count, "every page tool must declare `writes` explicitly");
  assert.equal((body.match(/^\s+annotations:\s/gm) || []).length, count, "every page tool must declare `annotations` explicitly");
});

test("webmcp.js is the only client module that uses document.modelContext", () => {
  // Anything reaching the API directly bypasses the safety note and the consent
  // gate, and its tools would keep working, so this cannot be left to review.
  // Going THROUGH webmcp.js (wm.registerTool) is exactly the point, so the rule
  // is about who READS the browser object, not who calls a method named like it.
  const clients = readdirSync("./src/client").filter((f) => f.endsWith(".ts") && !f.endsWith(".d.ts"));
  assert.ok(clients.length >= 15, `expected at least 15 client modules, found ${clients.length}`);
  // String bodies are blanked first. lens.js legitimately NAMES the API in the
  // readiness fix copy it shows a visitor ("Expose safe browser actions with
  // document.modelContext"), and a rule that cannot tell page copy from a call
  // would either fail on that sentence or be silenced into uselessness.
  // Strings FIRST, in ONE pass over all three quote styles, then comments.
  //
  // Both halves are load-bearing and the order is too. Three separate quote
  // passes is wrong: the double-quote pass runs first, so a ' ... " ... " ... '
  // string is chewed from the middle and whatever followed is exposed as if it
  // were code. And stripping comments BEFORE strings would eat the // inside a
  // URL literal. lens.js is the file that proves both, since it names this API
  // in visitor-facing copy, in a comment, and in an HTML string.
  const codeOnly = (src) =>
    src
      .replace(/"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|`(?:[^`\\]|\\.)*`/g, '""')
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/\/\/[^\n]*/g, "");
  const mentions = clients.filter((f) => /modelContext/.test(codeOnly(readFileSync(`./src/client/${f}`, "utf8")))).sort();
  assert.deepEqual(
    mentions,
    ["lens-boot.ts", "nav.ts", "webmcp.ts"],
    `only webmcp.js may own the WebMCP API, while nav.js and lens-boot.js may feature-check it; found: ${mentions.join(", ")}`,
  );
  // nav.js and lens-boot.js may READ the object to decide whether to spend an
  // import, and may never touch anything ON it. A count of mentions was wrong
  // the moment a second guard appeared (the tray reader needs its own), so the
  // rule is bare truthiness only: no property access, no call, no index.
  for (const [file, source] of [
    ["nav.js", NAV],
    ["lens-boot.js", LENS_BOOT],
  ]) {
    const uses = codeOnly(source).match(/modelContext\s*[.([]/g) || [];
    assert.deepEqual(uses, [], `${file} must only feature-check modelContext, never use it: found ${uses.join(", ")}`);
    assert.ok(/modelContext/.test(codeOnly(source)), `${file} should still feature-check before spending its WebMCP-only import`);
  }
  assert.ok(
    /document\.modelContext/.test(WEBMCP) && /\.registerTool\(/.test(WEBMCP),
    "webmcp.js should be the module that reads the API and registers against it",
  );
  // Both hosts, in both readers. The spec puts the object on `document`;
  // `navigator.modelContext` is the older shape and the one a polyfill or a
  // readiness scanner shims into a browser with no native API. Reading only
  // `document` is how isitagentready.com reported "No tools registered via
  // navigator.modelContext" against a page that registers 25 (2026-09-11), and
  // gating the import on one host while the module reads the other would fail
  // the same way with one more hop.
  assert.match(
    WEBMCP,
    /document\.modelContext\)\s*\|\|\s*\(globalThis\.navigator/,
    "webmcp.js must fall back to navigator.modelContext when document has none",
  );
  for (const [file, source] of [
    ["nav.js", NAV],
    ["lens-boot.js", LENS_BOOT],
  ]) {
    assert.match(
      codeOnly(source),
      /modelContext\s*\|\|\s*navigator\.modelContext/,
      `${file} must feature-check navigator.modelContext as well as document.modelContext`,
    );
  }
  // A shim need not implement getTools(), and a registration must not depend on
  // being able to list the catalog first: "cannot list" is not "already taken".
  assert.match(WEBMCP, /if \(!MC \|\| !MC\.getTools\) return \[\];/, "webmcp.js must tolerate a ModelContext with no getTools()");
});

test("a cold Lens document loads its page tools when WebMCP is available", () => {
  // Discovery needs the six definitions before interaction, not the 80+ KiB
  // client that executes them. The registrar must load eagerly in a capable
  // browser while lens.js stays behind saved state, human intent, or a tool call.
  assert.match(
    LENS_BOOT,
    /\(?document\.modelContext \|\| navigator\.modelContext\)?\s*\? import\("\/lens-webmcp\.js"\)/,
    "lens-boot.js must load the lightweight registrar in a WebMCP browser",
  );
  assert.match(
    LENS_BOOT,
    /if \(pageTools\)\s*pageTools\s*\.then\((?:function \(wm\)|\(wm\) =>) \{\s*return wm && wm\.boot\(load\);\s*\}\)/,
    "lens-boot.js must register page tools before interaction",
  );
  assert.match(
    LENS_BOOT,
    /import\("\/lens-webmcp\.js"\)\s*\.catch\((?:function \(\)|\(\) =>) \{\s*return null;\s*\}\)/,
    "a failed optional registrar import must not prevent the human Lens client from loading",
  );
  assert.doesNotMatch(LENS_BOOT, /document\.modelContext\s*\|\|\s*hasClientState\(\)/, "WebMCP discovery must not hydrate the full Lens client while idle");

  const from = LENS_WEBMCP.indexOf("async function execute"),
    to = LENS_WEBMCP.indexOf("const proxy");
  assert.ok(from >= 0 && to > from, "lens-webmcp.js lost execute() or the proxy after it; point this test at them");
  const execute = LENS_WEBMCP.slice(from, to);
  // Both calls must be there: indexOf answers -1 for a deleted loadClient(),
  // and -1 sorts before anything.
  const load = execute.indexOf("await loadClient()"),
    run = execute.indexOf("return handler(args)");
  assert.ok(load >= 0, "execute() must hydrate lens.js with await loadClient()");
  assert.ok(run >= 0, "execute() must reach the live handler");
  assert.ok(load < run, "a page-tool call must hydrate lens.js before reaching its live handler");
});

test("the early definitions and lazy Lens handlers stay one-to-one", () => {
  const start = LENS.indexOf("wmBridge.installHandlers({");
  const end = LENS.indexOf("\n  });", start);
  assert.ok(start > 0 && end > start, "could not find the Lens page-handler boundary");
  const handlers = [...LENS.slice(start, end).matchAll(/^\s{4}([a-z0-9_]+): (?:function|\([a-z, ]*\) =>)/gm)].map((m) => m[1]);
  assert.deepEqual(handlers, pageToolNames(), "every early page-tool definition needs exactly one closure-backed handler, in the same order");
});

test("successful registration repaints activity observers", () => {
  // Site tools and Lens tools register from separate async entry points. The
  // tray cannot assume either one wins the race; every successful registration
  // must notify it so 25 becomes 31 when the page tools arrive later.
  const start = WEBMCP.indexOf("export async function registerTool");
  assert.ok(start > 0, "registerTool moved; update this scanner");
  const body = WEBMCP.slice(start, WEBMCP.indexOf("// ---- the site's own /mcp tools", start));
  const countAt = body.indexOf("registered += 1");
  const notifyAt = body.indexOf("notify()", countAt);
  const returnAt = body.indexOf('return "registered"', countAt);
  assert.ok(countAt > 0 && notifyAt > countAt && returnAt > notifyAt, "registerTool must notify observers after incrementing the count and before returning");
});

test("webmcp.js ships as a minified asset with a readable twin", () => {
  const twins = new Map(minifiedScripts().map((row) => [row.file, row.twin]));
  assert.equal(
    twins.get("webmcp.js"),
    "/webmcp.src.js",
    "webmcp.js is missing from the client asset registry, so it would ship unminified and without a .src.js twin",
  );
  assert.equal(
    twins.get("lens-webmcp.js"),
    "/lens-webmcp.src.js",
    "lens-webmcp.js is missing from the client asset registry, so the early catalog would ship unminified",
  );
});

test("both entry points reach webmcp.js through an import specifier", () => {
  // The SOURCE keeps the plain specifier; the client asset registry's import loader rewrites it to
  // the hashed /a/ URL in the staged copies, and fails the build if it did not.
  for (const [file, source] of [
    ["nav.js", NAV],
    ["lens-webmcp.js", LENS_WEBMCP],
  ]) {
    assert.ok(/import\(\s*"\/webmcp\.js"\s*\)/.test(source), `${file} should load the WebMCP core with import("/webmcp.js")`);
  }
});

test("a tool that writes cannot reach its handler without passing the gate", () => {
  // Structural on purpose: the gate needs a real browser and a real person, and
  // node has neither. What IS checkable is that the one path to a writing tool's
  // handler runs through gate() first, in the single function that builds them.
  const start = WEBMCP.indexOf("export async function registerTool");
  assert.ok(start > 0, "registerTool moved; update this scanner");
  const body = WEBMCP.slice(start);
  const gateAt = body.indexOf("await gate(");
  const callAt = body.indexOf("await def.execute(");
  assert.ok(gateAt > 0 && callAt > 0, "registerTool no longer both gates and calls");
  assert.ok(gateAt < callAt, "the consent gate must run BEFORE the tool's own handler, or it is decoration");
  assert.ok(/if \(writes\) \{/.test(body), "the gate must be conditional on `writes`");
});

test("the agent-activity tray icon ships HIDDEN and is unhidden by script", () => {
  // The icon claims "an agent can drive this page", which is only true in a
  // browser that implements WebMCP. Shipping it visible would show a Safari
  // visitor a control for a thing their browser cannot do.
  assert.ok(/id: "axp-webmcp"[^}]*hidden: true/s.test(SHELL), "the webmcp tray item must declare hidden: true in shell-data.ts");
  assert.ok(
    /id=\\"axp-webmcp\\" class=\\"axp-trayico\\" hidden/.test(CHROME),
    "the generated chrome must carry the hidden attribute — re-run bun run gen:shell",
  );
  assert.ok(/ico\.hidden = false/.test(NAV), "nav.js must be what unhides it, and only after tools registered");
});

test("the tray reads the log rather than fetching it, and renders every outcome", () => {
  // The audit log is module state in this document. A reader that fetched would
  // be inventing an endpoint for data it already holds.
  assert.ok(/loadWebmcp/.test(NAV) && /loadWebmcp/.test(TRAY), "nav.js should pass a loadWebmcp reader and nav-tray.js should take it");
  // Anchored, so a renamed function or table reads as a moved test rather than
  // an empty slice that contains no fetch and passes.
  const from = TRAY.indexOf("function renderWebmcp"),
    to = TRAY.indexOf("var BALLOON");
  assert.ok(from >= 0 && to > from, "nav-tray.js lost renderWebmcp or the BALLOON table after it; point this test at them");
  const render = TRAY.slice(from, to);
  assert.ok(!/fetch\(/.test(render), "renderWebmcp must not fetch anything");
  // Inside renderWebmcp, since `"ok"` also appears elsewhere in the tray.
  for (const outcome of ["ok", "refused", "failed"]) {
    assert.ok(render.includes(`c.outcome === "${outcome}"`), `the balloon must render the ${outcome} outcome`);
  }
  // webmcp.js has to keep exporting what the tray reads.
  for (const name of ["summary", "onActivity"]) {
    assert.ok(new RegExp(`export function ${name}\\b`).test(WEBMCP), `webmcp.js must export ${name}; nav.js depends on it`);
  }
});

// Chrome 156 and Canary 159 keep readOnlyHint, untrustedContentHint and
// consequentialHint through registerTool (measured 2026-11-03), so what the
// registrar hands the browser is the claim an agent sees. This runs the real
// registerTool against a stand-in document.modelContext and reads back exactly
// what it was given.
// webmcp.ts captures the API once at module load, and bun test keys its module
// cache by path, ignoring the query (bun 1.4.6-canary.1, checked 2026-11-30),
// so every test that imports it shares one instance. Whichever test imports
// first decides what that instance captured; under --randomize that was the
// budget test, with no stand-in, and registerTool answered "unsupported"
// (issue 1599). Every import goes through here, so the stand-in is always the
// one captured. It sits on globalThis for the import and comes off right after.
const received: Array<{ name: string; annotations: unknown }> = [];
const handlers = new Map<string, (args: unknown, options?: { signal?: AbortSignal }) => Promise<any>>();
const fakeModelContext = {
  getTools: async () => received.map(({ name }) => ({ name })),
  registerTool: async (tool) => {
    received.push({ name: tool.name, annotations: tool.annotations });
    handlers.set(tool.name, tool.execute);
  },
};
async function loadWebmcp() {
  const had = Object.prototype.hasOwnProperty.call(globalThis, "document");
  const previous = (globalThis as any).document;
  (globalThis as any).document = { modelContext: fakeModelContext };
  try {
    return await import(new URL("../../client/webmcp.ts", import.meta.url).href);
  } finally {
    if (had) (globalThis as any).document = previous;
    else delete (globalThis as any).document;
  }
}

test("registerTool hands the browser the three WebMCP hints, derived from the tool's own claims", async () => {
  const wm = await loadWebmcp();
  const execute = () => "ok";
  // The /mcp vault writer: not read-only, so `writes` defaults on.
  assert.equal(
    await wm.registerTool({ name: "capture", description: "d", annotations: { readOnlyHint: false, untrustedContentHint: true }, execute }),
    "registered",
  );
  // A read that returns this origin's own text.
  assert.equal(
    await wm.registerTool({ name: "own_read", description: "d", annotations: { readOnlyHint: true, untrustedContentHint: false }, execute }),
    "registered",
  );
  // A Lens page tool: repaints the screen, writes nothing.
  assert.equal(
    await wm.registerTool({ name: "repaint", description: "d", annotations: { readOnlyHint: false, untrustedContentHint: true }, writes: false, execute }),
    "registered",
  );
  assert.deepEqual(received, [
    { name: "capture", annotations: { readOnlyHint: false, untrustedContentHint: true, consequentialHint: true } },
    { name: "own_read", annotations: { readOnlyHint: true, untrustedContentHint: false, consequentialHint: false } },
    { name: "repaint", annotations: { readOnlyHint: false, untrustedContentHint: true, consequentialHint: false } },
  ]);
});

// Just enough DOM for gate(): a dialog that shows, closes with an answer and
// fires its close event on a later task, the way a browser queues it.
function consentPage() {
  let shows = 0;
  class El extends EventTarget {
    children: El[] = [];
    style = {};
    textContent = "";
    returnValue = "";
    open = false;
    set innerHTML(_: string) {
      this.children = [];
    }
    setAttribute() {}
    append(...kids: El[]) {
      this.children.push(...kids);
    }
    appendChild(kid: El) {
      this.children.push(kid);
    }
    text(): string {
      return this.textContent + this.children.map((c) => c.text()).join(" ");
    }
    showModal() {
      this.open = true;
      shows++;
    }
    close(value: string) {
      if (!this.open) return;
      this.open = false;
      this.returnValue = value;
      setTimeout(() => this.dispatchEvent(new Event("close")), 0);
    }
  }
  const body = new El();
  return { document: { body, createElement: () => new El() }, dialog: () => body.children[0], shows: () => shows };
}

test("two writing calls at once each get their own consent dialog and answer", async () => {
  const wm = await loadWebmcp();
  const ran: string[] = [];
  const annotations = { readOnlyHint: false };
  for (const name of ["write_a", "write_b", "write_c"])
    assert.equal(await wm.registerTool({ name, description: "d", annotations, execute: () => ran.push(name) }), "registered");
  const page = consentPage();
  const tick = () =>
    new Promise((resolve) => {
      setTimeout(resolve, 5);
    });
  const previous = Object.getOwnPropertyDescriptor(globalThis, "document");
  Object.defineProperty(globalThis, "document", { value: page.document, configurable: true, writable: true });
  try {
    const cancelled = new AbortController();
    const a = handlers.get("write_a")!({ to: "first" });
    const b = handlers.get("write_b")!({ to: "second" }, { signal: cancelled.signal }).catch((error: unknown) => (error as Error).name);
    const c = handlers.get("write_c")!({ to: "third" });
    await tick();
    assert.match(page.dialog().text(), /write_a.*first/s, "the first call asks first");
    // Cancelling a queued call must leave the question on screen alone.
    cancelled.abort();
    await tick();
    assert.equal(page.dialog().open, true, "cancelling the second call closed the first call's question");
    page.dialog().close("yes");
    await a;
    await tick();
    assert.deepEqual(ran, ["write_a"], "one Allow once ran more than the call it was asked about");
    assert.equal(await b, "AbortError");
    assert.match(page.dialog().text(), /write_c.*third/s);
    page.dialog().close("no");
    assert.equal((await c).isError, true);
    assert.deepEqual(ran, ["write_a"]);
    assert.equal(page.shows(), 2, "the cancelled call should never have asked");
  } finally {
    if (previous) Object.defineProperty(globalThis, "document", previous);
    else delete (globalThis as any).document;
  }
});

test("every Lens page tool marks its output untrusted", () => {
  const start = LENS_WEBMCP.indexOf("const defs = [");
  const end = LENS_WEBMCP.indexOf("\n  ];", start);
  assert.ok(start > 0 && end > start, "the defs array moved; point this test at it");
  const body = LENS_WEBMCP.slice(start, end);
  // Each handler returns wmScreen(), which carries the scanned site's final URL
  // and Content-Type, so none of the six returns only this origin's text.
  const count = pageToolNames().length;
  assert.ok(count >= 6, `expected at least 6 page tools, found ${count}`);
  assert.equal((body.match(/untrustedContentHint: true/g) || []).length, count);
});

// The page reads the catalog from a hashed immutable file, because the
// tools/list POST it replaced cost 15.6 KB on every document (2026-12-26). These
// run the real registerSiteTools() against a counted fetch, so a page that goes
// back to asking the server fails on the count.
const CATALOG = "/webmcp-tools.json";

async function registerWith(answerCatalog: () => Promise<Response>) {
  const wm = await loadWebmcp();
  const calls: string[] = [];
  const tools: any[] = [];
  const original = { ...fakeModelContext };
  using _fetch = routeFetch({
    [`https://aadhar.sh${CATALOG}`]: () => {
      calls.push(CATALOG);
      return answerCatalog();
    },
    "https://aadhar.sh/mcp": async (request) => {
      calls.push(`/mcp ${(await request.clone().json()).method}`);
      return handleSiteMcp(request, {}, { waitUntil() {} });
    },
  });
  fakeModelContext.getTools = async () => tools;
  fakeModelContext.registerTool = async (tool) => {
    tools.push(tool);
  };
  try {
    const out = await wm.registerSiteTools();
    const registering = calls.splice(0);
    const call = async (name: string) => {
      const result = await tools.find((tool) => tool.name === name).execute({});
      return { result, calls: calls.splice(0) };
    };
    return { out, calls: registering, tools, read: await call("now_playing"), write: await call("representation_capture") };
  } finally {
    fakeModelContext.getTools = original.getTools;
    fakeModelContext.registerTool = original.registerTool;
  }
}

const catalogFile = readFileSync(`./public${CATALOG}`, "utf8");
const siteNames = SITE_MCP_TOOLS.map((tool) => tool.name);

test("the browser's catalog file is the served tools/list, cut to the four fields registration reads", async () => {
  const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} });
  const request = new Request("https://aadhar.sh/mcp", { method: "POST", headers: { "content-type": "application/json" }, body });
  const { result } = await (await handleSiteMcp(request, {}, { waitUntil() {} })).json();
  assert.ok(result.tools.length >= 20, `expected at least 20 server tools, found ${result.tools.length}`);
  assert.deepEqual(
    JSON.parse(catalogFile),
    result.tools.map(({ name, description, inputSchema, annotations }) => ({ name, description, inputSchema, annotations })),
    "public/webmcp-tools.json drifted from /mcp: run bun run gen:mcp-cards",
  );
});

test("registration reads the catalog file and asks /mcp only to run a tool", async () => {
  const page = await registerWith(async () => new Response(catalogFile));
  assert.deepEqual(page.calls, [CATALOG]);
  assert.deepEqual(page.out, { registered: siteNames, taken: [], failed: [] });
  assert.deepEqual(page.read.calls, ["/mcp tools/call"]);
  // No document.body here, so the consent gate refuses before anything is sent.
  assert.deepEqual(page.write.calls, []);
  assert.match(page.write.result.content[0].text, /^Refused by the person/);
});

test("a catalog file that fails asks /mcp once and registers the same tools", async () => {
  const describe = (tools: any[]) => tools.map(({ name, description, inputSchema, annotations }) => ({ name, description, inputSchema, annotations }));
  const expected = describe((await registerWith(async () => new Response(catalogFile))).tools);
  const failures: Record<string, () => Promise<Response>> = {
    "404 after a deploy": async () => new Response("not found", { status: 404 }),
    "a JSON 404": async () => new Response("{}", { status: 404 }),
    "network error": async () => Promise.reject(new TypeError("Failed to fetch")),
    "cut off mid-body": async () => new Response(catalogFile.slice(0, 9000)),
  };
  for (const [name, answer] of Object.entries(failures)) {
    const page = await registerWith(answer);
    assert.deepEqual(page.calls, [CATALOG, "/mcp tools/list"], name);
    assert.deepEqual(describe(page.tools), expected, name);
  }
});

// Chrome's WebMCP tool guidance suggests a budget per field: 30 characters for
// a tool name, 500 for its description, 150 for each parameter description
// (https://developer.chrome.com/docs/ai/webmcp/secure-tools, read 2026-11-03).
// A description past it still registers, so nothing fails loudly; the agent
// just reads a longer prompt. The description that counts is the one the
// browser receives, ours plus the safety line webmcp.ts appends, so this
// measures registeredDescription(), the function registerTool() builds it with,
// for every /mcp tool (each page registers them all) and every Lens page tool.
const BUDGET = { name: 30, description: 500, parameter: 150 };

type Registered = { name: string; description: string; inputSchema?: { properties?: Record<string, { description?: string }> } };

async function lensPageTools() {
  // lens-webmcp.ts publishes its handoff on window at module load.
  const had = Object.prototype.hasOwnProperty.call(globalThis, "window");
  const previous = (globalThis as any).window;
  (globalThis as any).window = {};
  try {
    const lens = await import(new URL("../../client/lens-webmcp.ts", import.meta.url).href);
    // /lens renders one tab per LENS_TAB_LABELS key, and lens_show lists them
    // all in its description, so the full set is the longest it gets.
    const src = readFileSync("./src/worker/lens.ts", "utf8");
    const start = src.indexOf("const LENS_TAB_LABELS = {");
    const body = src.slice(start, src.indexOf("\n};", start));
    const tabs = [...body.matchAll(/^  ([a-z]+): "/gm)].map((m) => m[1]);
    assert.ok(tabs.length >= 10, `expected at least 10 Lens tabs in LENS_TAB_LABELS, found ${tabs.length}`);
    return lens.pageTools(tabs);
  } finally {
    if (had) (globalThis as any).window = previous;
    else delete (globalThis as any).window;
  }
}

function overBudget(tools: Registered[]): string[] {
  const over: string[] = [];
  for (const tool of tools) {
    if (tool.name.length > BUDGET.name) over.push(`${tool.name}: name is ${tool.name.length} characters, budget ${BUDGET.name}`);
    if (tool.description.length > BUDGET.description)
      over.push(`${tool.name}: description is ${tool.description.length} characters, budget ${BUDGET.description}`);
    for (const [param, schema] of Object.entries(tool.inputSchema?.properties ?? {})) {
      const length = schema.description?.length ?? 0;
      if (length > BUDGET.parameter) over.push(`${tool.name}.${param}: description is ${length} characters, budget ${BUDGET.parameter}`);
    }
  }
  return over;
}

test("every WebMCP tool fits Chrome's character budgets as registered", async () => {
  const { registeredDescription } = await loadWebmcp();
  const server = SITE_MCP_TOOLS.map((tool) => ({
    name: tool.name,
    // The same shape registerSiteTools() builds from a tools/list answer.
    description: registeredDescription({ description: tool.description, annotations: tool.annotations || {} }),
    inputSchema: tool.inputSchema,
  }));
  const page = (await lensPageTools()).map((def) => ({ ...def, description: registeredDescription(def) }));
  // FLOORS, so a list that comes back empty can't pass by measuring nothing.
  assert.ok(server.length >= 20, `expected at least 20 /mcp tools, measured ${server.length}`);
  assert.ok(page.length >= 6, `expected at least 6 Lens page tools, measured ${page.length}`);
  const measured = [...server, ...page];
  // Every measured description carries the appended safety line, so the
  // number below is the one the browser saw and not the bare source string.
  assert.deepEqual(
    measured.filter((t) => !/ \[safety: [^\]]+\]$/.test(t.description)).map((t) => t.name),
    [],
  );
  assert.deepEqual(overBudget(measured), []);
});

test("the budget check reports a description one character over", () => {
  const description = "x".repeat(BUDGET.description + 1);
  const parameter = "y".repeat(BUDGET.parameter + 1);
  assert.deepEqual(overBudget([{ name: "fits", description: "short", inputSchema: { properties: { q: { description: "short" } } } }]), []);
  assert.deepEqual(overBudget([{ name: "n".repeat(31), description, inputSchema: { properties: { q: { description: parameter } } } }]), [
    `${"n".repeat(31)}: name is 31 characters, budget 30`,
    `${"n".repeat(31)}: description is 501 characters, budget 500`,
    `${"n".repeat(31)}.q: description is 151 characters, budget 150`,
  ]);
});
