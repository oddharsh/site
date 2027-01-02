// ── /lens clears every tab on a new scan, and answers the keyboard ──────────
// Two bugs and two accessibility gaps found by the 2026-10-24 ponytail pass over
// /lens, pinned here so they stay fixed.
//
// A new scan, an error and Back each reset the tabs' results by hand, and all
// three lists missed Tools, NLWeb and Markdown: site A's catalogue showed on site
// B, and a request in flight when the next scan began left its tab "pending" for
// good. One clearScanResults() now covers every tab, and the first test fails
// when a tab adds a result or busy flag the reset does not clear.
import { setImmediate } from "node:timers/promises";
import { assert, readFileSync, test } from "../../../tools/tests/contract-shared.ts";
import { browserJavaScript } from "../../../tools/lib/browser-source.ts";
import { LENS_TAB_ORDER, renderLensShell } from "../lens.ts";

const client = readFileSync("./src/client/lens.ts", "utf8");

const lift = (from: string, to: string) => {
  const start = client.indexOf(from);
  const end = client.indexOf(to, start);
  assert.ok(start >= 0 && end > start, `${from.trim()} is where this test reads it`);
  return client.slice(start, end);
};

// The shell is one IIFE over the DOM, so this runs its opt-in tabs lifted out of
// it. fakeImport() hands back a script whose run() answers when the test says so.
function shell() {
  const source = browserJavaScript(
    `var data = null, nlwebQuery = "", box = null, activeScan = null, snapshot = null, humanPage = null, lastShotUrl = null;
     var browserData = null, browserRecipeData = null, browserBusy = false, cloudflareData = null, cloudflareBusy = false;
     var lens = "readiness", view = "both", panels = {}, readinessView = {}, deltaLab = {};
     var machineBody = { querySelector: (id) => (id === "#lx-nlweb-q" ? box : null) };
     function runCloudflareScore() {}
     function section() { return "not run"; }
     function renderMachine() { drawn(); box = null; }
     ${lift("  function lazyScript<T>", "  const panels = ")}
     ${lift("  function optInTab(", "  async function runCloudflareScore() {")}
     ${lift("  function ensureReadinessSources() {", "  function lensAnatomy() {")}
     ${lift("  function retryFailedIslands() {", "  // Commit a view and tab together.")}
     ${lift("  function clearScanResults() {", "  function showError(")}
     return {
       optIn, runTab, optInPane, ensureReadinessSources, retryFailedIslands,
       scan(url) { clearScanResults(); data = { url }; },
       rewrite(question) { nlwebQuery = question; },
       type(question) { box = { value: question }; },
     };`.replace(/\bimport\(/g, "fakeImport("),
    "shell.ts",
  );
  const asked: { script: string; url: string; question: string; answer: (state: any) => void }[] = [];
  let online = true;
  let imports = 0;
  let draws = 0;
  const fakeImport = async (script: string) => {
    imports++;
    if (!online) throw new TypeError("Failed to fetch dynamically imported module");
    const run = (url: string, question: string) => {
      const { promise, resolve: answer } = Promise.withResolvers();
      asked.push({ script, url, question, answer });
      return promise;
    };
    const island = { run, render: (state: any) => JSON.stringify(state) };
    return { LensReader: island, LensWire: island, LensTools: island, LensNlweb: island, LensMarkdown: island };
  };
  // oxlint-disable-next-line typescript/no-implied-eval -- runs this repo's own source
  const lens = new Function("fakeImport", "drawn", source)(fakeImport, () => draws++);
  return { ...lens, asked, draws: () => draws, imports: () => imports, connect: (on: boolean) => void (online = on) };
}

// Until 2026-12 the definition left the page with the title once the hover script
// loaded, and a term takes no focus, so only a mouse could reach it.
test("a glossary term still carries its definition once the hover script has loaded", async () => {
  const source = browserJavaScript(
    `const esc = String, GLOSS = { "llms-txt": { label: "llms.txt", plain: "A guide for models." } };
     ${lift("  var hoistLive = false;", "  // Hand-placed term")}
     ${lift("  const isTouch = ", "  function bytes(n) {")}
     return () => abbr("llms-txt", "llms.txt");`.replace(/\bimport\(/g, "fakeImport("),
    "terms.ts",
  );
  const attributes: Record<string, string> = { title: "A guide for models." };
  const served = {
    title: attributes.title,
    setAttribute: (name: string, value: string) => (attributes[name] = value),
    removeAttribute: (name: string) => delete attributes[name],
  };
  const document = { getElementById: () => ({}), querySelectorAll: () => [served] };
  const fakeImport = async () => ({ createHoist: () => {} });
  // oxlint-disable-next-line typescript/no-implied-eval -- runs this repo's own source
  const drawn = new Function("document", "matchMedia", "fakeImport", source)(document, () => ({ matches: false }), fakeImport);
  assert.equal(drawn(), '<abbr class="lx-term" data-t="llms-txt" title="A guide for models.">llms.txt</abbr>');
  await setImmediate();
  assert.equal(drawn(), '<abbr class="lx-term" data-t="llms-txt" aria-description="A guide for models.">llms.txt</abbr>');
  assert.deepEqual(attributes, { "aria-description": "A guide for models." }, "the terms the server drew keep theirs too");
});

test("a new scan, an error and Back clear every tab's result and busy flag", () => {
  const reset = client.match(/function clearScanResults\(\) \{([\s\S]*?)\n {2}\}/);
  assert.ok(reset, "clearScanResults() is the one reset");
  // every per-scan result and busy flag the shell declares; `data` is the scan
  // itself, the head-to-head keeps its own reset (exitVs), and initialData is
  // the server-rendered seed
  const declared = [...client.matchAll(/^ {2}var (\w+(?:Data|Busy))\b/gm)].map((m) => m[1]).filter((n) => !n.startsWith("vs") && n !== "initialData");
  assert.ok(declared.length >= 5, `found only ${declared.length} result variables: the pattern stopped matching`);
  const missing = declared.filter((n) => !new RegExp(`\\b${n} = (?:null|false);`).test(reset[1]));
  assert.deepEqual(missing, [], "clearScanResults() must clear these");
  const lens = shell();
  const tabs = Object.values<any>(lens.optIn);
  assert.equal(tabs.length, 5, "Reader, Wire, Tools, NLWeb and Markdown");
  for (const tab of tabs) Object.assign(tab, { state: { ok: true }, busy: true });
  lens.scan("https://b.test/");
  assert.deepEqual(
    tabs.map((tab) => [tab.state, tab.busy]),
    tabs.map(() => [null, false]),
    "the opt-in tabs too",
  );
  assert.equal((client.match(/clearScanResults\(\);/g) ?? []).length, 3, "run(), showError() and the Back handler each call it");
});

test("every lens tab has its own idle primer", () => {
  const primers = client.match(/var primers = \{([\s\S]*?)\n {4}\};/)?.[1];
  assert.ok(primers);
  const without = LENS_TAB_ORDER.filter((k) => !new RegExp(`^ {6}${k}: \\{`, "m").test(primers));
  assert.deepEqual(without, [], "a tab with no primer shows Anatomy's");
});

test("a late Browser Run reply never lands on the next scan", () => {
  const browser = readFileSync("./src/client/lens-browser.ts", "utf8");
  assert.match(client, /const owner = data;\s+const stale = \(\) => data !== owner;/, "even a rescan of the same URL invalidates a pending result");
  assert.equal((client.match(/if \(stale\(\)\) return/g) ?? []).length, 3, "the script, the success and the failure callback each check it");
  assert.match(browser, /if \(onError\(error\) === false\) return;\s+body\.innerHTML = unavailable/, "the island asks before it paints a failure");
});

test("the status line is a live region", async () => {
  const html = await (await renderLensShell({}, { view: "both", lens: "anatomy" })).text();
  assert.match(html, /<div class="lx-status" id="lx-status" role="status">/, "a screen reader hears scan progress and failures");
});

test("arrow keys, Home and End move through the views and the lens tabs", () => {
  assert.match(client, /viewGroup\.addEventListener\("keydown", arrowKeys\("\.lx-seg"\)\)/);
  assert.match(client, /lensGroup\.addEventListener\("keydown", arrowKeys\("\.lx-tab"\)\)/);
  for (const key of ["ArrowRight", "ArrowLeft", "ArrowDown", "ArrowUp", "Home", "End"]) assert.ok(client.includes(`"${key}"`), `${key} is handled`);
  // roving tabindex: only the selected item is in the Tab order, after every change
  assert.match(client, /b\.setAttribute\("tabindex", b\.classList\.contains\("is-on"\) \? "0" : "-1"\)/);
  const selection = client.match(/function selectPane\([\s\S]*?\n {2}\}/)?.[0];
  assert.ok(selection);
  assert.match(selection, /aria-selected[\s\S]*updateModeUi\(\);[\s\S]*syncRoving\(\);/, "sync after setting both the tab and the view");
  assert.equal((selection.match(/syncRoving\(\);/g) ?? []).length, 1);
  assert.equal((selection.match(/renderMachine\(\);/g) ?? []).length, 1);
});

// The same pass folded five lazy-tab loaders into one, now runTab(). Each copy
// had its own late-reply check and no test held any of them; now these do.
for (const name of ["reader", "wire", "tools", "nlweb", "markdown"])
  test(`a late reply from the ${name} tab never lands on the next scan`, async () => {
    const lens = shell();
    const tab = lens.optIn[name];
    lens.scan("https://a.test/");
    const first = lens.runTab(name);
    void lens.runTab(name);
    await setImmediate();
    assert.equal(lens.asked.length, 1, "a second click while it's busy asks nothing");
    assert.equal(lens.optInPane(name), '{"pending":true}');

    lens.scan("https://b.test/");
    const second = lens.runTab(name);
    await setImmediate();
    const before = lens.draws();
    lens.asked[0].answer({ from: "a" });
    await first;
    assert.deepEqual([tab.state, tab.busy, lens.draws()], [null, true, before], "A's answer paints nothing and leaves B's busy flag alone");
    lens.asked[1].answer({ from: "b" });
    await second;
    assert.deepEqual([tab.state, tab.busy, lens.draws()], [{ from: "b" }, false, before + 1]);
    assert.deepEqual(
      lens.asked.map((a: any) => [a.script, a.url]),
      [
        [`/lens-${name}.js`, "https://a.test/"],
        [`/lens-${name}.js`, "https://b.test/"],
      ],
    );
  });

test("an opt-in tab whose script loads after the next scan began asks nothing", async () => {
  const lens = shell();
  lens.scan("https://a.test/");
  const late = lens.runTab("wire");
  lens.scan("https://b.test/");
  await late;
  assert.equal(lens.asked.length, 0, "a trace costs a browser session");
});

test("an opt-in tab whose script fails to load goes back to its card, and its button asks again", async () => {
  const lens = shell();
  lens.scan("https://a.test/");
  lens.connect(false);
  await lens.runTab("tools");
  assert.deepEqual([lens.optIn.tools.busy, lens.optIn.tools.state, lens.optInPane("tools")], [false, null, "not run"]);
  lens.connect(true);
  void lens.runTab("tools");
  await setImmediate();
  assert.equal(lens.asked.length, 1);
});

// Agent-ready? starts Reader after every draw, and a script that fails to load
// draws the tab. Until 2026-12-27 those 2 fed each other: with the script
// blocked, Chrome asked for it about 65 times a second for as long as the tab
// stayed open.
test("Agent-ready? asks once for a Reader script that won't load, then again when the visitor picks a tab", async () => {
  const lens = shell();
  lens.scan("https://a.test/");
  lens.connect(false);
  for (let draw = 0; draw < 5; draw++) {
    lens.ensureReadinessSources();
    await setImmediate();
  }
  // lens-kit.js and lens-reader.js, once each
  assert.equal(lens.imports(), 2);
  lens.connect(true);
  lens.retryFailedIslands();
  lens.ensureReadinessSources();
  await setImmediate();
  assert.equal(lens.asked.length, 1);
});

// lens_run_tab rewrites NLWeb's question mid-flight. The answer to the old one
// must not be labelled with the new one, and dropping it without letting go of
// the busy flag left the tab "asking…" and wmSettle waiting out its full 90 s.
test("NLWeb asks again when its question changed while it was asking", async () => {
  const lens = shell();
  lens.scan("https://a.test/");
  lens.type("  one ");
  const run = lens.runTab("nlweb");
  await setImmediate();
  lens.rewrite("two");
  lens.asked[0].answer({ to: "one" });
  await setImmediate();
  assert.deepEqual([lens.optIn.nlweb.state, lens.optIn.nlweb.busy], [null, true], "the first answer paints nothing");
  lens.asked[1].answer({ to: "two" });
  await run;
  assert.deepEqual([lens.optIn.nlweb.state, lens.optIn.nlweb.busy], [{ to: "two" }, false]);
  assert.deepEqual(
    lens.asked.map((a: any) => a.question),
    ["one", "two"],
  );
});

test("the Browser pane's no-JS floor says interaction needs JavaScript", async () => {
  const html = await (await renderLensShell({}, { view: "both", lens: "anatomy" })).text();
  assert.match(html, /<div class="lx-body" id="lx-browser-body">[\s\S]*?href="\/lens\/browser\?recipes=1"[\s\S]*?id="lx-browser-run"/);
});

test("the WebMCP section never hands a visitor the owner's lab script", () => {
  const browser = readFileSync("./src/client/lens-browser.ts", "utf8");
  const worker = readFileSync("./src/worker/lens.ts", "utf8");
  assert.doesNotMatch(browser, /node tools\/lens-webmcp/);
  assert.doesNotMatch(worker.match(/webmcp: \{\s*status: "lab-required",\s*detail: "([^"]*)"/)?.[1] ?? "missing", /tools\/|missing/);
});
