// ── /lens clears every tab on a new scan, and answers the keyboard ──────────
// Two bugs and two accessibility gaps found by the 2026-10-24 ponytail pass over
// /lens, pinned here so they stay fixed.
//
// A new scan, an error and Back each reset the tabs' results by hand, and all
// three lists missed Tools, NLWeb and Markdown: site A's catalogue showed on site
// B, and a request in flight when the next scan began left its tab "pending" for
// good. One clearScanResults() now covers every tab, and the first test fails
// when a tab adds a result or busy flag the reset does not clear.
import { assert, readFileSync, test } from "../../../tools/tests/contract-shared.ts";
import { LENS_TAB_ORDER, renderLensShell } from "../lens.ts";

const client = readFileSync("./src/client/lens.ts", "utf8");

test("a new scan, an error and Back clear every tab's result and busy flag", () => {
  const reset = client.match(/function clearScanResults\(\) \{([\s\S]*?)\n {2}\}/);
  assert.ok(reset, "clearScanResults() is the one reset");
  // every per-scan result and busy flag the shell declares; `data` is the scan
  // itself, the head-to-head keeps its own reset (exitVs), and initialData is
  // the server-rendered seed
  const declared = [...client.matchAll(/^ {2}var (\w+(?:Data|Busy))\b/gm)].map((m) => m[1]).filter((n) => !n.startsWith("vs") && n !== "initialData");
  assert.ok(declared.length >= 14, `found only ${declared.length} tab variables: the pattern stopped matching`);
  const missing = declared.filter((n) => !new RegExp(`\\b${n} = (?:null|false);`).test(reset[1]));
  assert.deepEqual(missing, [], "clearScanResults() must clear these");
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
  assert.equal((client.match(/if \(stale\(\)\) return/g) ?? []).length, 2, "both the success and the failure callback check it");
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

// The same pass folded five lazy-tab loaders into runLazyTab(). Each copy had
// its own late-reply check and no test held any of them; now one does.
test("a late lazy-tab reply never lands on the next scan", () => {
  const body = client.match(/function runLazyTab\([\s\S]*?\n {2}\}\n/)?.[0];
  assert.ok(body, "runLazyTab() is where this test reads it");
  assert.equal((body.match(/if \(!settled\(\)\) return;/g) ?? []).length, 2, "both the reply and the failure check the scan is still current");
  // A reply for an old NLWeb question (lens_run_tab rewrites it mid-flight)
  // must release the busy flag it set before it is dropped, or the tab reads
  // "asking…" and the agent's wmSettle waits out its full 90 s.
  const settled = body.match(/function settled\(\) \{([\s\S]*?)\n {4}\}/)?.[1];
  assert.ok(settled, "settled() is where this test reads it");
  assert.match(
    settled,
    /if \(!sameScan\(\)\) return false;\s+t\.setBusy\(false\);\s+if \(!t\.current \|\| t\.current\.holds\(\)\) return true;\s+t\.current\.rerun\(\);/,
  );
  assert.match(client, /current: \{ holds: \(\) => askedFor === nlwebQuery, rerun: runNlweb \}/, "NLWeb asks again for the question now on screen");
  assert.match(body, /if \(!sameScan\(\)\) return;/, "a script that loads after the next scan began does nothing");
  for (const island of ["LensReader", "LensWire", "LensTools", "LensNlweb", "LensMarkdown"])
    assert.match(client, new RegExp(`runLazyTab\\(\\{\\s+island: "${island}"`), `${island} loads through runLazyTab()`);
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
