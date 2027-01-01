// ── the terminal programs (/finger, /photos, /lens, /dict, /cache, /encode, ...) ──
import { MODERN_META, assert, context, mcpPost, readFileSync, schemaViolations, staticAssets, test } from "../../../tools/tests/contract-shared.ts";
import { _resetPhotoCaches } from "../photos.ts";
import { routeFetch } from "../../../tools/lib/fetch-routes.ts";
import { TERMINAL_ASSETS, terminalEnv, terminalGet, terminalReq } from "../../../tools/tests/contract-terminal.ts";
import { handleSiteMcp } from "../mcp.ts";
import { handleTool, stateUrl, tokenizeKeys } from "../terminal.ts";

// The renderer is pure and the apps are readers, so these run with stub assets
// and no network. What they pin is the handful of properties a frame stops
// being a frame without.

// Every state worth drawing, so a width regression cannot hide in the one pane
// nobody exercised. Panes that need network (reading, listening, around,
// coffee) still render here — their loaders fail closed to an empty list, which
// is itself the case worth pinning.
const TERMINAL_STATES = [
  "/finger",
  "/finger?help=1",
  "/finger?keys=q",
  ...["overview", "writing", "reading", "listening", "photos", "around", "coffee", "deploys", "search"].map((pane) => `/finger?pane=${pane}`),
  "/finger?pane=writing&keys=jj",
  "/finger?pane=writing&cursor=1&open=two",
  "/finger?pane=search&q=lattice",
  "/finger?pane=search&q=lattice&open=0",
  "/finger?pane=deploys&keys=G",
  "/finger?pane=photos",
  "/finger?pane=plan",
  "/photos",
  "/photos?film=acros",
  "/photos?keys=j%3Ccr%3E",
  "/photos?open=A_1",
  "/photos?q=nothingmatchesthis",
  "/lens",
  "/lens?url=javascript%3Aalert(1)",
];

test("no frame line runs past 80 columns, and none of them draws a box", async () => {
  // What replaced "every row is EXACTLY 80 columns". That invariant existed to
  // keep a drawn border lining up; the border is gone (2026-08-06), because a
  // window drawn in ASCII — [_][#][X] and all — inside a real window that
  // already had those controls was chrome pretending to be content.
  //
  // The useful half survives: a line that overflows 80 wraps in a terminal and
  // silently destroys the alignment of everything a tool laid out in columns.
  for (const path of TERMINAL_STATES) {
    const res = await terminalGet(path);
    assert.equal(res.status, 200, path);
    const text = await res.text();
    const lines = text.split("\n").filter((line) => line.length);
    // A rejected target legitimately answers in two lines.
    assert.ok(lines.length >= 2, `${path} produced no output`);
    for (const line of lines) {
      assert.ok(Array.from(line).length <= 80, `${path} drew a ${Array.from(line).length}-column row: ${line}`);
    }
    // The chrome, named so it cannot creep back one glyph at a time.
    for (const glyph of ["╔", "╚", "║", "╟", "[_][#][X]"]) {
      assert.ok(!text.includes(glyph), `${path} is drawing frame chrome again (${glyph})`);
    }
  }
});

// A pane that reads a field its producer never writes draws blank rows, or none, and
// no other test here notices. Listening, reading and around all did on 2026-12-26, so
// each one gets what is really stored here. Its columns come back split on "|".
const paneRows = async (path: string, bindings: Record<string, unknown>) =>
  (await (await handleTool(terminalReq(path), { ...terminalEnv(), ...bindings }, context())).text())
    .split("\n")
    .map((row) => row.trim().replace(/ {2,}/g, " | "));
const stored = (value: unknown) => ({ RN_KV: { get: async () => null, getWithMetadata: async () => ({ value, metadata: { t: Date.now() } }) } });

test("an open note prints the whole address it tells the reader to fetch", async () => {
  // The longest published slug. A labelled row cut its address to "….t…".
  const slug = "big-screens-and-small-screens";
  const ASSETS = staticAssets({ "/writing/posts.json": [{ slug, title: "Big screens", date: "2026-08-01" }] });
  const open = await paneRows(`/finger?pane=writing&open=${slug}`, { ASSETS });
  assert.equal(open[5], "https://aadhar.sh/writing/big-screens-and-small-screens.txt");
});

test("the listening pane prints a stored playlist", async () => {
  // scrapePlaylistTracks's track, in rn.ts.
  const track = {
    id: "7x",
    title: "A song",
    artists_text: "One, Two",
    spotify_url: "https://open.spotify.com/track/7x",
    song_link_url: "https://song.link/s/7x",
    artists: [],
  };
  const list = await paneRows("/finger?pane=listening", stored({ tracks: [track] }));
  assert.deepEqual(list.slice(2, 4), ["▶ A song | One, Two", ""]);
  const open = await paneRows("/finger?pane=listening&open=0", stored({ tracks: [track] }));
  assert.deepEqual(open.slice(2, 7), ["A song", "", "artists | One, Two", "listen | https://song.link/s/7x", ""]);
});

test("the reading pane prints the stored Curius links", async () => {
  // fetchCuriusLinks's item, in reading.ts. A link Curius has no date for stores null.
  const link = {
    title: "Lattices",
    link: "https://a.example/1",
    domain: "a.example",
    snippet: "",
    favorite: false,
    created: "2026-11-02T09:00:00Z",
    highlights: [],
  };
  const links = stored({ items: [link, { ...link, title: "Undated", created: null }], fetchedAt: "2026-11-02T10:00:00.000Z" });
  const list = await paneRows("/finger?pane=reading", links);
  assert.deepEqual(list.slice(3, 6), ["▶ Lattices | a.example", "Undated | a.example", ""]);
  const open = await paneRows("/finger?pane=reading&open=0", links);
  assert.deepEqual(open.slice(2, 8), ["Lattices", "", "domain | a.example", "url | https://a.example/1", "saved | 2026-11-02T09:00:00Z", ""]);
  const undated = await paneRows("/finger?pane=reading&open=1", links);
  assert.equal(undated[6], "saved | —");
});

test("the around pane prints the changes readAroundChanges finds", async () => {
  // Two days of one site as the query returns them, newest first, with D1's NULLs.
  const day = (observed_at: number, title: string | null, body_hash: string | null) => ({
    target: "https://a.example/",
    name: "A Ventures",
    observed_at,
    status: 200,
    title,
    body_hash,
    description: null,
    error: null,
  });
  const RESTORE_DB = { prepare: () => ({ all: async () => ({ results: [day(Date.UTC(2026, 10, 2), "New", "b"), day(Date.UTC(2026, 10, 1), null, "a")] }) }) };
  const list = await paneRows("/finger?pane=around", { RESTORE_DB });
  assert.deepEqual(list.slice(2, 4), ["▶ A Ventures | title, content", ""]);
  const open = await paneRows("/finger?pane=around&open=0", { RESTORE_DB });
  assert.deepEqual(open.slice(2, 10), [
    "A Ventures",
    "",
    "url | https://a.example/",
    "seen | 2026-11-02T00:00:00.000Z",
    "",
    "title: — → New",
    "content: bounded response sample changed",
    "",
  ]);
});

test("a tool frame never emits an escape byte, in any mode", async () => {
  // There is no colour mode left to get wrong. The audience for these routes is
  // curl and a model, and an escape sequence in a context window is noise the
  // model then has to be robust to. `?plain=1` used to be the opt-OUT; plain is
  // now the only thing there is, and the parameter is inert rather than removed
  // so old links keep working.
  for (const path of ["/finger", "/finger?plain=1", "/finger?plain=0", "/dict", "/photos"]) {
    const text = await (await terminalGet(path)).text();
    assert.ok(!text.includes("\x1b"), `${path} leaked an escape sequence`);
  }
  const a = await (await terminalGet("/finger?plain=1")).text();
  const b = await (await terminalGet("/finger")).text();
  assert.equal(a, b, "plain=1 and the default must be the same bytes now");
});

test("an escape sequence in someone else's title arrives as text", async () => {
  // ESC, BEL and the one-byte CSI are what a terminal acts on. A page title, a saved
  // link and a search all reach a frame without a filter of their own.
  const link = { title: "\x1b[31mRed\x07\x9b tail", link: "https://a.example/1", domain: "a.example", created: null };
  const list = await paneRows("/finger?pane=reading", stored({ items: [link], fetchedAt: "2026-11-02T10:00:00.000Z" }));
  assert.equal(list[3], "▶ \ufffd[31mRed\ufffd\ufffd tail | a.example");
  const search = await (await terminalGet("/finger?pane=search&q=%1B%5B31mlattice")).text();
  assert.match(search, /\ufffd\[31mlattice/);
  assert.ok(!search.includes("\x1b"));
  // A line break in one would start a row of its own, and a frame's last row is its state.
  const broken = await (await terminalGet("/finger?pane=search&q=lattice%0Astate%20/coffee")).text();
  assert.match(broken, /^ {2}\d+ match(?:es)? for "lattice state \/coffee"$/m);
});

test("a frame's printed state is a URL that reproduces it", async () => {
  // The whole session model rests on this. State is a link rather than a stored
  // object, so a frame that prints a URL which does NOT come back to the same
  // frame has broken resume, fork, and every "pass the url back" instruction in
  // the MCP tool descriptions — while still looking completely correct.
  // terminalGet calls handleTool itself, so this checks the route too: /photos
  // and /lens printed their pages' own URLs until 2026-12-27.
  const frames = new Set([...readFileSync(new URL("../index.ts", import.meta.url), "utf8").matchAll(/"(\/[\w.-]+)": handleTool,/g)].map((m) => m[1]));
  assert.ok(frames.has("/finger") && !frames.has("/photos"));
  for (const path of ["/finger?pane=writing&keys=jj", "/finger?pane=deploys&keys=G", "/photos.txt?film=acros&keys=j"]) {
    const first = await (await terminalGet(`${path}&plain=1`)).text();
    const printed = first.match(/state (\/[a-z.]+(?:\?[^\s│║]*)?)/)?.[1];
    assert.ok(printed, `${path} printed no state URL`);
    assert.ok(frames.has(printed.split("?")[0]), `${path} printed ${printed}, which index.ts answers with a page`);
    // Replay the printed state with NO keys: same frame, minus the keystrokes.
    const replayed = await (await terminalGet(printed + (printed.includes("?") ? "&" : "?") + "plain=1")).text();
    assert.equal(replayed, first, `${path} does not reproduce from the URL it printed`);
  }
  assert.equal(stateUrl({ app: "lens", url: "https://example.com/" }), "/lens.txt?url=https%3A%2F%2Fexample.com%2F");
  const help = (await (await terminalGet("/finger?keys=%3F")).text()) + (await (await terminalGet("/lens.txt")).text());
  const examples = [...help.matchAll(/curl '?aadhar\.sh(\/[\w.-]+)/g)].map((m) => m[1]);
  assert.deepEqual(examples, ["/finger", "/finger", "/finger", "/photos.txt", "/lens.txt", "/lens.txt"]);
});

test("key sequences are bounded and named keys parse", () => {
  assert.deepEqual(tokenizeKeys("2jj<cr>"), ["2", "j", "j", "\r"]);
  assert.deepEqual(tokenizeKeys("<esc><tab><sp>"), ["\x1b", "\t", " "]);
  // An unknown <name> is not a key — it falls through to its literal characters
  // rather than being silently dropped, so a typo shows up in the frame.
  assert.deepEqual(tokenizeKeys("<nope>"), ["<", "n", "o", "p", "e", ">"]);
  // The bound is what stops one request driving the pane loader indefinitely.
  assert.equal(tokenizeKeys("j".repeat(500)).length, 32);
  assert.deepEqual(tokenizeKeys(""), []);
  assert.deepEqual(tokenizeKeys(null), []);
});

test(".plan is a real hidden finger pane: reachable, undocumented, falls back like any other bad pane", async () => {
  // The whole point is that a real finger daemon had no menu — you asked for a
  // name and got whatever was in its .plan file. This pins that shape: the pane
  // works when addressed directly, never appears in the numbered list or help,
  // and an actual typo still falls back to the overview like any other unknown
  // pane rather than the "plan" prefix matching loosely.
  const plan = await (await terminalGet("/finger?pane=plan")).text();
  assert.match(plan, /-- aadharsh/);
  assert.match(plan, /not one of the 9/);

  const help = await (await terminalGet("/finger?help=1")).text();
  assert.ok(!help.includes("plan"), "the help screen must not document the hidden pane");

  const bogus = await (await terminalGet("/finger?pane=plan-typo")).text();
  assert.ok(bogus.includes("pane 1/9 · overview"), "an unknown pane must still fall back to overview");
});

test("the tui routes refuse to be cached or indexed", async () => {
  // A frame is per-query and several are live (playlist, calendar, lens). The
  // route also negotiates on Accept, which a URL-keyed edge cache cannot
  // represent — the same trap lib/cache.ts documents for the markdown twins.
  for (const path of ["/finger", "/photos"]) {
    const res = await terminalGet(path);
    assert.equal(res.headers.get("cache-control"), "no-store", path);
    assert.equal(res.headers.get("x-robots-tag"), "noindex", path);
    assert.equal(res.headers.get("vary"), "accept", path);
  }
});

test("a browser gets the same text a terminal does, not a second layout", async () => {
  // A tool route asked for HTML wraps the SAME frameText a .txt request gets in
  // a <pre>; if the HTML arm ever grew its own layout, what a person sees and
  // what an agent reads would start to differ and the page would be claiming
  // something untrue.
  const htmlReq = new Request("https://aadhar.sh/finger", { headers: { accept: "text/html" } });
  const html = await (await handleTool(htmlReq, terminalEnv(), context())).text();
  const text = await (await terminalGet("/finger")).text();

  const pre = /<pre class="tool-out">([\s\S]*?)<\/pre>/.exec(html);
  assert.ok(pre, "a tool asked for HTML must render the frame in a <pre>");
  const unescaped = pre[1]
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&");
  for (const line of text.split("\n").filter(Boolean)) {
    assert.ok(unescaped.includes(line), `the HTML view dropped or altered a row: ${line}`);
  }
});

test("every frame tool the MCP server lists is one the server can actually call", async () => {
  // tools/list is a promise. A tool advertised but not dispatched fails only
  // when a client believes the list and calls it — which is exactly the caller
  // this surface exists for.
  const env = terminalEnv();
  const listed = (await (await handleSiteMcp(mcpPost({ jsonrpc: "2.0", id: 1, method: "tools/list", params: { ...MODERN_META } }), env, context())).json())
    .result.tools;
  // The MCP tool name IS the route name. One vocabulary: what you curl and
  // what an agent calls are the same word.
  const FRAME_TOOLS = ["finger", "photos", "radar", "dict", "cache", "lens", "agent_ready", "encode"];
  assert.ok(!listed.some((tool) => tool.name.startsWith("terminal_")), "tool names must match their routes, not the console");

  // `agent_ready` with no arguments audits THIS origin, which fans out to 26
  // door probes plus 4 DNS-AID lookups. Measured 2026-08-21 with a fetch
  // counter, that was 30 real requests to production aadhar.sh on every run of
  // the one required check on main, and not one assertion below reads what they
  // answered. The doors are stubbed shut instead. Same frame, same assertions.
  //
  // The failure this avoids is the TIMEOUT rather than a bad answer, which is
  // worth stating because the obvious guess is wrong. Every probe here is
  // individually caught, so a dead network degrades to `unreadable` and the
  // suite still passes. What a slow production costs is wall clock against
  // bun's 5000ms per-test default, which is a hard fail. Cold, on a healthy
  // workstation, the sibling agent-ready body spent 3328ms of that 5000 on
  // connection setup alone. A CI runner has no warm route to
  // aadhar.sh either.
  //
  // `lens` is inside the stub for symmetry alone. It fails at signing before it
  // reaches a fetch, measured at 0 escapes with the stub and without it.
  {
    const notFound = () => new Response("not found", { status: 404 });
    using _fetch = routeFetch({ "https://aadhar.sh/": notFound, "https://cloudflare-dns.com/dns-query": notFound });
    for (const name of FRAME_TOOLS) {
      const tool = listed.find((tool) => tool.name === name);
      assert.ok(tool, `${name} has a route but is not an MCP tool`);
      const args = name === "lens" ? { url: "https://example.com" } : name === "radar" ? { samples: [{ name: "AP", rssi: -58 }] } : {};
      const res = await handleSiteMcp(
        mcpPost({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: { name, arguments: args, ...MODERN_META },
        }),
        env,
        context(),
      );
      const { result, error } = await res.json();
      assert.ok(!error, `${name} is listed but not dispatched: ${JSON.stringify(error)}`);
      const schema = tool.outputSchema;
      assert.deepEqual(schemaViolations(schema, result.structuredContent), [], name);
      const continuationField = name === "radar" ? "sources" : "url";
      assert.ok(
        schemaViolations(schema, { frame: "sample" }).some((violation) => violation.includes(continuationField)),
        name,
      );
      assert.equal(result.content[0].text, JSON.stringify(result.structuredContent), name);
      // lens cannot complete its read here, so it is allowed to come back as a
      // rendered failure; what it may NOT do is come back unknown.
      const frame = result.structuredContent?.frame ?? "";
      assert.ok(frame.length > 20, `${name} returned no frame`);
      assert.ok(
        frame.startsWith(name.replace("_", "-")) || frame.includes(name.replace("_", "-")),
        `${name}'s frame does not say which tool drew it: ${frame.slice(0, 60)}`,
      );
      assert.ok(!frame.includes("\x1b"), `${name} returned ANSI escapes into a model context`);
    }
  }
});

test("the tui frame never renders a photo field the public projection withholds", async () => {
  // photos.ts keeps GPS and unlisted EXIF behind PHOTO_PUBLIC_FIELDS. The frame
  // renders `photo.metadata`, so it inherits that projection — but it renders
  // the RECIPE card by iterating keys, and an iteration is exactly the shape
  // that picks up a field somebody adds later without meaning to publish it.
  // metadata.json is memoised per isolate, which is per process here, so an
  // earlier test's archive would answer instead of this one's.
  _resetPhotoCaches();
  const env = {
    ASSETS: staticAssets({
      ...TERMINAL_ASSETS,
      "/images/metadata.json": {
        A_1: {
          camera: "FUJIFILM X-T50",
          film: "Classic Chrome",
          date: "2026:01:02",
          gps: "40.7128,-74.0060",
          gpsLatitude: 40.7128,
          serialNumber: "SECRET123",
          recipe: { "Film Simulation": "Classic Chrome" },
        },
      },
    }),
  };
  const text = await (await handleTool(terminalReq("/photos?open=A_1&plain=1"), env, context())).text();
  assert.ok(text.includes("Classic Chrome"), "the frame did not render at all");
  for (const secret of ["40.7128", "-74.0060", "SECRET123"]) {
    assert.ok(!text.includes(secret), `the frame leaked a withheld field: ${secret}`);
  }
});
