// ── no shell page paints its window half parsed ──────────────────────────────
// On a slow CPU Chrome yields the HTML parser mid-document and paints what it
// has, and markup parsed after that frame moves the window (luna.css's
// .window:has(>.axp-tasks) rail, the HyperCam band's padding). browser:check
// read it on a GitHub runner at 4x throttle as layout shift on /coffee,
// /lwe/dac, /garage/resample and four more, on about 1 load in 2. DESKTOP_HOLD
// holds the first frame until #axp-first, the script that ends the shell, has
// run (gen-desktop-partial.ts has the measurements; gotcha 136, gotcha 148).
//
// Every renderer that ships the desktop chrome is separate code, so each one is
// rendered here: a new scaffold that copies DESKTOP_CHROME without the hold
// would paint half a window again, and only a throttled browser would notice.
import { readFileSync } from "node:fs";
import { assert, test } from "../../../tools/tests/contract-shared.ts";
import { lunaPage } from "../lib/chrome.ts";
import { DESKTOP_CHROME, DESKTOP_FIRST_FRAME, DESKTOP_HOLD } from "../lib/desktop.ts";
import { unsafeHtml } from "../lib/html.ts";
import { streamLensShell } from "../lens.ts";
import { renderWritingIndex } from "../writing.ts";
import { bookingPage } from "../../../cal/src/templates.ts";
import { renderSerendipityPage } from "../../../serendipity/serendipity.ts";
import { parserBlocker, staticShellPages } from "../../../tools/photos/gen-desktop-partial.ts";

/** Whether the page holds its first frame for the shell. Throws if it holds for an element it never
 *  ships, or if a body tag stops the parser on the way there. */
function holds(html: string, label: string): boolean {
  const head = html.slice(0, html.indexOf("</head>"));
  const count = head.split(DESKTOP_HOLD).length - 1;
  const target = html.includes('<script id="axp-first"');
  assert.ok(count <= 1, `${label}: ${count} holds in <head>`);
  assert.equal(count === 1, target, `${label}: ${target ? "ships #axp-first with no hold in <head>" : "holds for #axp-first, which it never ships"}`);
  assert.equal(parserBlocker(html), null, `${label}: a body tag holds the first frame for its own download`);
  return target;
}

test("the check fails on a shell page with no hold, and on a hold with no shell (control)", () => {
  const script = '<script id="axp-first"></script>';
  assert.throws(() => holds(`<head></head><body>${script}</body>`, "no hold"), /no hold in <head>/);
  assert.throws(() => holds(`<head>${DESKTOP_HOLD}</head><body></body>`, "no shell"), /never ships/);
  assert.throws(() => holds(`<head></head><body>${DESKTOP_HOLD}${script}</body>`, "in body"), /no hold in <head>/);
  assert.equal(holds(`<head>${DESKTOP_HOLD}</head><body>${script}</body>`, "held"), true);
  assert.equal(holds("<head></head><body></body>", "standalone"), false);
});

// Gotcha 118: with the hold, a body tag that stops the parser holds first paint
// for its own download. Build step 5f runs the same check on every staged page.
test("no body tag stops the parser before the hold lifts", () => {
  const page = (tag: string) => `<head>${DESKTOP_HOLD}</head><body>${tag}<nav id="axp-icons"></nav></body>`;
  assert.equal(parserBlocker(page('<link rel="stylesheet" href="/quiz.css">')), '<link rel="stylesheet" href="/quiz.css">', "an in-body stylesheet passed");
  assert.equal(parserBlocker(page('<script src="/quiz.js"></script>')), '<script src="/quiz.js">', "a synchronous script passed");
  const harmless = [
    '<link rel="stylesheet" href="/x.css" media="print">',
    '<script src="/nav.js" defer></script>',
    '<script type="island" src="/quiz.js"></script>',
    "<script>1</script>",
  ];
  for (const tag of harmless) assert.equal(parserBlocker(page(tag)), null, `${tag} downloads nothing the parser waits for`);
  assert.equal(parserBlocker('<body><nav id="axp-icons"></nav><link rel="stylesheet" href="/quiz.css"></body>'), null, "past the hold it is free");
});

test("the script the hold waits for is the last thing in the shell, so it can reach all of it", () => {
  assert.ok(DESKTOP_CHROME.endsWith(DESKTOP_FIRST_FRAME));
  assert.ok(DESKTOP_FIRST_FRAME.startsWith('<script id="axp-first">'));
});

test("every static shell page holds its first frame", () => {
  const pages = staticShellPages();
  const held = pages.filter((file) => holds(readFileSync(file, "utf8"), file));
  assert.equal(held.length, pages.length, `${pages.length - held.length} static shell pages ship no #axp-first`);
  assert.ok(held.length >= 40, `only ${held.length} static shell pages found`);
});

test("the worker scaffolds hold theirs, and the standalone cal host has nothing to hold for", async () => {
  const shell = { HOST_NAME: "aadhar.sh", HOST_PUBLIC_URL: "https://aadhar.sh", BASE_PATH: "/coffee" };
  const env = { ASSETS: { fetch: async () => new Response(readFileSync("src/content/writing/posts.json", "utf8")) } };
  const pages: [string, string][] = [
    ["lunaPage", await (await lunaPage({ title: "t", body: unsafeHtml("<p>x</p>") })).text()],
    ["/serendipity", await renderSerendipityPage().text()],
    ["/writing", await (await renderWritingIndex(env)).text()],
    ["/coffee", bookingPage(shell)],
  ];
  for (const [label, html] of pages) assert.equal(holds(html, label), true, `${label}: lost the shell`);
  assert.equal(holds(bookingPage({ HOST_NAME: "aadhar.sh", HOST_PUBLIC_URL: "https://aadhar.sh" }), "cal.aadhar.sh"), false);
});

test("a page streamed in two parts holds for the end of the first, with the window's frame ahead of it", async () => {
  const state = { view: "both", lens: "anatomy", counterfactuals: {} };
  const page = await streamLensShell("https://example.com/", state, async () => ({ ok: false, error: "x" }));
  const reader = page.body?.getReader();
  const { value } = (await reader?.read()) ?? {};
  const first = new TextDecoder().decode(value);
  // The whole desktop is in it, ahead of the window it usually follows.
  assert.ok(!first.includes(DESKTOP_HOLD));
  assert.ok(first.includes(DESKTOP_CHROME) && first.indexOf(DESKTOP_CHROME) < first.indexOf('<div class="window"'));
  // Back and Forward parse after it, so its script runs again behind them.
  assert.ok(first.lastIndexOf(DESKTOP_FIRST_FRAME) > first.indexOf('class="axp-histnav"'));
  assert.equal(first.split('<link rel="expect" href="#lx-wait" blocking="render">').length, 2);
  // The held element is the last thing sent, so nothing in this part paints half parsed.
  assert.match(first, /<p class="lx-spin lx-wait" id="lx-wait" role="status">(?:(?!<\/p>)[\s\S])*<\/p>$/);
  // The rail that widens the window is already in it.
  assert.ok(first.includes('class="axp-tasks"') && first.includes('id="lx-panes"'));
  // What follows paints as it parses, so the panes stay hidden until the sheet
  // behind the last one shows them.
  const { value: rest } = (await reader?.read()) ?? {};
  const second = new TextDecoder().decode(rest);
  assert.ok(first.includes(".lx-wait ~ .lx-pane { visibility:hidden; }"));
  assert.equal(second.lastIndexOf('<section class="lx-pane '), second.indexOf('<section class="lx-pane lx-pane-browser"'));
  assert.match(
    second,
    /<\/section><style>\.lx-wait\{display:none\}\.lx-wait~\.lx-pane\{visibility:visible\}#main\{overflow-y:auto\}<\/style>\s*<\/div>\s*<div class="lx-status"/,
  );
  assert.ok(!second.includes(DESKTOP_CHROME));
});
