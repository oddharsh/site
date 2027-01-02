// ── browser:check --changed reads the pages a diff reaches, or all of them ───
import { assert, test } from "./contract-shared.ts";
import { pageOf, pageWeight, reach, rereadsEverything, sampled, seededPages, shardPages } from "../lib/browser-pages.ts";

const sources = new Map([
  ["src/pages/lwe/dac.html", '<link href="/luna.css"><script src="/lwe/ask.js"></script><script src="/nav.js"></script>'],
  ["src/pages/lwe/knots.html", '<link href="/luna.css"><script src="/nav.js"></script>'],
  ["src/pages/garage/htmx.html", '<link href="/luna.css"><link href="/prose.css"><script src="/nav.js"></script>'],
  ["src/client/lwe/ask.ts", "export {};"],
  ["src/client/nav.ts", 'import "./nav-tips.ts";'],
  ["src/client/nav-tips.ts", "export {};"],
  ["src/client/orphan.ts", "export {};"],
  ["src/styles/luna.css", "body {}"],
  ["src/styles/prose.css", "p {}"],
  ["src/worker/home.ts", 'const css = "/luna.css";'],
]);

test("browser:check: a page's own document reaches that page", () => {
  assert.deepEqual(reach(["src/pages/lwe/dac.html", "src/pages/lwe/knots.html"], sources), { pages: ["/lwe/dac", "/lwe/knots"] });
  assert.equal(pageOf("src/pages/index.html"), "/");
  assert.equal(pageOf("src/pages/lwe/index.html"), "/lwe");
});

test("browser:check: an asset reaches the pages that load it, through imports", () => {
  assert.deepEqual(reach(["src/client/lwe/ask.ts"], sources), { pages: ["/lwe/dac"] });
  assert.deepEqual(reach(["src/styles/prose.css"], sources), { pages: ["/garage/htmx"] });
  assert.deepEqual(reach(["src/client/nav-tips.ts"], sources), { pages: ["/garage/htmx", "/lwe/dac", "/lwe/knots"] });
});

test("browser:check: what it can't place reaches every page", () => {
  assert.deepEqual(reach(["src/styles/luna.css"], sources), { all: "src/worker/home.ts names src/styles/luna.css" });
  assert.deepEqual(reach(["src/client/orphan.ts"], sources), { all: "nothing under src/ names src/client/orphan.ts" });
  assert.deepEqual(reach(["src/worker/home.ts"], sources), { all: "src/worker/home.ts can reach any page" });
  assert.deepEqual(reach([".github/workflows/ci.yml"], sources), { all: ".github/workflows/ci.yml can reach any page" });
});

test("browser:check: docs, tests and other workflows reach no page", () => {
  assert.deepEqual(reach(["docs/GOTCHAS.md", "tools/tests/x.test.ts", ".github/workflows/photos.yml", "README.md"], sources), { pages: [] });
  assert.deepEqual(reach(["docs/GOTCHAS.md", "src/pages/lwe/knots.html"], sources), { pages: ["/lwe/knots"] });
});

// The bundler resolves the build's own imports, so a module the build gains is
// asked about too. build.ts loads the bake into a module graph of its own, which
// the bundler can't follow, so the bake is an entry point here.
test("browser:check: every tool the build loads can reach any page", async () => {
  const built = await Bun.build({ entrypoints: ["tools/build.ts", "tools/bake-worker-pages.ts"], target: "bun", packages: "external", metafile: true });
  const tools = Object.keys(built.metafile?.inputs ?? {}).filter((path) => path.startsWith("tools/"));
  assert.ok(tools.includes("tools/build/compress.ts"), "control: the graph holds a module build.ts imports");
  assert.deepEqual(
    tools.filter((path) => "pages" in reach([path], sources)),
    [],
  );
});

test("browser:check: a change to the check itself rereads every page, whatever the served diff says", () => {
  assert.equal(rereadsEverything(["src/worker/home.ts", "config/browser-budget.json"], "browser"), "config/browser-budget.json changes how pages are read");
  assert.equal(rereadsEverything(["config/bun-pin.json"], "browser"), "config/bun-pin.json changes how pages are read");
  assert.equal(rereadsEverything(["tools/lib/browser-channel.ts"], "browser"), "tools/lib/browser-channel.ts changes how pages are read");
  assert.equal(rereadsEverything(["src/worker/home.ts", "src/dict/p-dict/about.dict", "bun.lock", "tools/lib/changed-pages.ts"], "browser"), undefined);
});

test("act:check: its own script and budget reread every page, and the other check's do not", () => {
  assert.equal(rereadsEverything(["tools/check-interactions.ts"], "act"), "tools/check-interactions.ts changes how pages are read");
  assert.equal(rereadsEverything(["config/interaction-budget.json"], "act"), "config/interaction-budget.json changes how pages are read");
  assert.equal(rereadsEverything(["tools/lib/browser-readings.ts"], "act"), "tools/lib/browser-readings.ts changes how pages are read");
  assert.equal(rereadsEverything(["tools/check-browser.ts", "config/browser-budget.json"], "act"), undefined);
  assert.equal(rereadsEverything(["tools/check-interactions.ts", "config/interaction-budget.json"], "browser"), undefined);
  // Neither check script nor budget is served, so the map places them on no page.
  assert.deepEqual(reach(["tools/check-interactions.ts", "tools/check-browser.ts", "config/interaction-budget.json", "config/browser-budget.json"], sources), {
    pages: [],
  });
});

// A ci.yml cut to what sameReading compares: the top level and three jobs.
const ci = (top: string, browser: string, act: string, other: string) =>
  [
    "name: ci",
    `env: { FLAG: ${top} }`,
    "jobs:",
    "  browser-check:",
    `    run: browser ${browser}`,
    "",
    "  # A comment above the next job belongs to no job.",
    "  act-check:",
    `    run: act ${act}`,
    "  routes-remote:",
    `    run: routes ${other}`,
    "",
  ].join("\n");
const workflow = (base: string, head: string) => ({ base, head });
const CI = ".github/workflows/ci.yml";

test("both checks: an edit to another ci.yml job, or a comment, rereads no page", () => {
  const base = ci("a", "b", "c", "d");
  for (const check of ["browser", "act"] as const) {
    assert.equal(rereadsEverything([CI], check, workflow(base, ci("a", "b", "c", "e"))), undefined);
    assert.equal(rereadsEverything([CI], check, workflow(base, base.replace("belongs to no job", "says anything"))), undefined);
  }
});

test("both checks: an edit to the check's own job, or to the workflow's top level, rereads every page", () => {
  const base = ci("a", "b", "c", "d");
  assert.equal(rereadsEverything([CI], "browser", workflow(base, ci("a", "B", "c", "d"))), `${CI} changes how pages are read`);
  assert.equal(rereadsEverything([CI], "act", workflow(base, ci("a", "B", "c", "d"))), undefined);
  assert.equal(rereadsEverything([CI], "act", workflow(base, ci("a", "b", "C", "d"))), `${CI} changes how pages are read`);
  assert.equal(rereadsEverything([CI], "browser", workflow(base, ci("a", "b", "C", "d"))), undefined);
  for (const check of ["browser", "act"] as const) {
    assert.equal(rereadsEverything([CI], check, workflow(base, ci("A", "b", "c", "d"))), `${CI} changes how pages are read`);
  }
});

test("both checks: a ci.yml without the check's job, or with no texts to compare, rereads every page", () => {
  const base = ci("a", "b", "c", "d");
  const gone = base.replace("  act-check:", "  act-later:");
  assert.equal(rereadsEverything([CI], "act", workflow(gone, gone)), `${CI} changes how pages are read`);
  assert.equal(rereadsEverything([CI], "act"), `${CI} changes how pages are read`);
});

test("both checks: a change to how workerd boots the site rereads every page, since both sides of the served diff boot through it", () => {
  for (const check of ["browser", "act"] as const) {
    assert.equal(rereadsEverything(["tools/lib/workerd-serve.ts"], check), "tools/lib/workerd-serve.ts changes how pages are read");
    assert.equal(rereadsEverything(["tools/lib/workerd-boot.ts"], check), "tools/lib/workerd-boot.ts changes how pages are read");
    assert.equal(rereadsEverything(["tools/lib/workerd-lane.ts"], check), undefined);
  }
});

test("act:check: the shards read each page once, heaviest page first to the lightest shard", () => {
  assert.equal(pageWeight('<button>a</button><input><div role="button">b</div><p>c</p>', 60), 6);
  assert.equal(pageWeight("<button>".repeat(80), 60), 63, "a page is operated up to its cap");
  const weights = new Map([
    ["/a", 4],
    ["/b", 63],
    ["/c", 30],
    ["/d", 30],
  ]);
  assert.deepEqual([shardPages(weights, 1, 2), shardPages(weights, 2, 2)], [["/b"], ["/c", "/d", "/a"]]);
  assert.deepEqual(
    [1, 2, 3, 4, 5].map((i) => shardPages(weights, i, 5)),
    [["/b"], ["/c"], ["/d"], ["/a"], []],
  );
});

test("browser:check: a change to how seeded rows render reaches the pages that draw them, and act:check seeds none", () => {
  assert.deepEqual(seededPages(["tools/lib/worst-case.ts"], "browser"), ["/guestbook", "/serendipity"]);
  assert.deepEqual(seededPages(["serendipity/companies.ts", "src/worker/home.ts"], "browser"), ["/serendipity"]);
  assert.deepEqual(seededPages(["src/worker/guestbook.ts", "serendipity/serendipity.ts"], "browser"), ["/guestbook", "/serendipity"]);
  assert.deepEqual(seededPages(["src/worker/home.ts", "tools/lib/changed-pages.ts"], "browser"), []);
  assert.deepEqual(seededPages(["tools/lib/worst-case.ts", "serendipity/serendipity.ts"], "act"), []);
});

// The 1-in-n sample is dropped only when every served byte matches the base
// (gotcha 132). "No page changed" isn't enough: a Worker route a page fetches
// after load changes no document.
const EVERY = ["/", "/a", "/b", "/c", "/d", "/e"];

test("browser:check: identical served bytes sample nothing", () => {
  assert.deepEqual(sampled({ every: EVERY, pages: [], n: 5, turn: 0, identical: true }), []);
});

test("browser:check: no changed page but different served bytes still samples its slice", () => {
  assert.deepEqual(sampled({ every: EVERY, pages: [], n: 5, turn: 0, identical: false }), ["/", "/e"]);
  assert.deepEqual(sampled({ every: EVERY, pages: [], n: 5, turn: 1, identical: false }), ["/a"]);
});

test("browser:check: the slice skips the pages the change already reads, and n = 0 samples nothing", () => {
  assert.deepEqual(sampled({ every: EVERY, pages: ["/"], n: 5, turn: 0, identical: false }), ["/a"]);
  assert.deepEqual(sampled({ every: EVERY, pages: [], n: 0, turn: 0, identical: false }), []);
});
