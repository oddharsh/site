// ── the dispatch pipeline, called rather than read ──────────────────────────
// src/worker/dispatch.ts owns the order a request meets things in (preview
// guard, early-data guard, host handling, routing, 404 recovery, ledgers, log
// line, security headers), and src/worker/routes.ts owns the route facts. Both
// load outside workerd, so these tests hand createDispatch() fake handlers and a
// fake env.ASSETS and watch what a request does. Until 2026-10-02 the same claims
// were pinned by `indexOf` offsets and regexes over index.ts's source text,
// because index.ts imports `cloudflare:workers` and cannot load here (gotcha 16).
import { assert, context, test } from "../../../tools/tests/contract-shared.ts";
import { createDispatch, isEdgeCacheable } from "../dispatch.ts";
import type { DispatchHandlers, RouteHandler } from "../dispatch.ts";
import { ALBUMS, albumPath } from "../albums.ts";
import { CACHEABLE_PATHS, EXACT_METHODS, EXACT_PATHS, EXACT_ROUTES, PREFIX_ROUTES, SELF_FETCH_PATHS } from "../routes.ts";
import { apiMethods } from "../lib/api-contract.ts";
import { _resetSitemap } from "../lib/not-found.ts";
import { handleSiteMcp } from "../mcp.ts";
import { installTracing } from "../lib/trace.ts";
import { noteFailure } from "../lib/failure-note.ts";

// The Worker entry parses a request's URL once and hands it down; these stand in for it.
const edgeCacheableAt = (request: Request) => isEdgeCacheable(request, new URL(request.url));

const html = (body) => new Response(`<!doctype html><title>${body}</title>`, { headers: { "content-type": "text/html; charset=utf-8" } });

function fakeHandlers(record: (call: any) => void = () => {}): DispatchHandlers {
  const fake =
    (id: string): RouteHandler =>
    (request, env) => {
      record({ id, env, request });
      return html(id);
    };
  return {
    // SAFETY: one entry per route in routes.ts, so every id is covered;
    // Object.fromEntries can't carry the id union through to its keys.
    exact: Object.fromEntries(EXACT_ROUTES.map((r) => [r.path, fake(r.path)])) as DispatchHandlers["exact"],
    prefix: Object.fromEntries(PREFIX_ROUTES.map((r) => [r.label, fake(r.label)])) as DispatchHandlers["prefix"],
    album: (album, request, env) => {
      record({ id: `album:${album.slug}`, env, request });
      return html(album.slug);
    },
    calHost: fake("calHost"),
  };
}

// One fake handler per route id, each recording which id answered and the env
// it was handed, plus an ASSETS binding that serves a two-page sitemap and 404s
// everything else, the way the asset layer does.
function rig(overrides: Record<string, any> = {}) {
  const calls: any[] = [];
  const handlers = { ...fakeHandlers((c) => calls.push(c)), ...overrides };
  const assetPaths: any[] = [];

  const env: any = {
    ASSETS: {
      fetch: async (request) => {
        const path = new URL(typeof request === "string" ? request : request.url).pathname;
        if (path === "/sitemap.xml") {
          return new Response("<urlset><url><loc>https://aadhar.sh/reading</loc></url><url><loc>https://aadhar.sh/garage/horizon</loc></url></urlset>");
        }
        assetPaths.push(path);
        return new Response("", { status: 404 });
      },
    },
  };
  const ctx = { waitUntil() {}, passThroughOnException() {} };
  const dispatch = createDispatch(handlers);
  return {
    calls,
    assetPaths,
    env,
    ctx,
    ids: () => calls.map((c) => c.id),
    dispatch,
    serve: (url, init?: any) => dispatch.serveWorkerRequest(new Request(url, init), env, ctx),
    route: (url, init?: any) => dispatch.route(new Request(url, init), env, ctx),
  };
}

test("the early-data guard answers before any route handler runs", async () => {
  const r = rig();
  const early = await r.serve("https://aadhar.sh/hit", { headers: { "early-data": "1" } });
  assert.equal(early.status, 425, "a replayable GET-shaped write is refused in early data");
  assert.deepEqual(r.ids(), [], "the /hit handler must not run: a guard after routing has already lost");
  // the control: the same request after the handshake reaches the handler, so
  // the empty list above is the guard and not a rig that cannot see calls
  const plain = await r.serve("https://aadhar.sh/hit");
  assert.equal(plain.status, 200);
  assert.deepEqual(r.ids(), ["/hit"]);
});

test("the preview guard answers before routing, and a preview read is noindexed", async () => {
  const r = rig();
  const host = "https://abc12345-aadhar-sh.example.workers.dev";
  assert.equal((await r.serve(`${host}/webmention`, { method: "POST", body: "source=a&target=b" })).status, 403, "a POST on a preview is refused");
  assert.equal((await r.serve(`${host}/hit`)).status, 403, "a GET-shaped write on a preview is refused");
  assert.deepEqual(r.ids(), [], "neither handler ran on the preview host");
  // the control: a read passes straight through, which is what the URL is for
  const read = await r.serve(`${host}/reading`);
  assert.equal(read.status, 200);
  assert.deepEqual(r.ids(), ["/reading"]);
  assert.equal(read.headers.get("x-robots-tag"), "noindex, nofollow");
});

// It used to key on `onPreview` alone, which left cal.aadhar.sh publishing
// /coffee at a second hostname (cal's templates carry no rel=canonical).
test("every hostname but the canonical one is noindexed, and the canonical one is not", async () => {
  const r = rig();
  const cal = await r.serve("https://cal.aadhar.sh/coffee");
  assert.deepEqual(r.ids(), ["calHost"], "cal.aadhar.sh goes to the cal host handler before any table");
  assert.equal(cal.headers.get("x-robots-tag"), "noindex, nofollow", "the booking page must not be indexable at a second hostname");
  // the control, and the regression that would matter most: a bug here deindexes the real site
  const site = await r.serve("https://aadhar.sh/reading");
  assert.equal(site.headers.get("x-robots-tag"), null);
  assert.ok(site.headers.get("content-security-policy"), "the security headers are applied on the way out");
});

test("a .pages.dev host is redirected to the canonical one without routing", async () => {
  const r = rig();
  const res = await r.serve("https://aadhar-sh.pages.dev/reading?x=1");
  assert.equal(res.status, 301);
  assert.equal(res.headers.get("location"), "https://aadhar.sh/reading?x=1");
  assert.deepEqual(r.ids(), []);
});

test("a 404 is recovered on the site and left alone on cal.aadhar.sh", async () => {
  _resetSitemap();
  try {
    const r = rig({ calHost: () => new Response("not found", { status: 404 }) });
    // a careless spelling of a sitemap page is redirected to it
    const typo = await r.serve("https://aadhar.sh/Reading/");
    assert.equal(typo.status, 301);
    assert.equal(typo.headers.get("location"), "https://aadhar.sh/reading");
    // a generic miss names itself and points at the sitemap
    const miss = await r.serve("https://aadhar.sh/no-such-page");
    assert.equal(miss.status, 404);
    assert.ok(r.assetPaths.includes("/no-such-page"), "an unrouted path falls through to the asset layer");
    assert.match(await miss.text(), /no-such-page/);
    assert.match(miss.headers.get("link") || "", /sitemap/, "the miss carries the discovery Link set");
    // the controls: a POST is not a lookup, and cal's misses would be pointed
    // at paths on a different host
    const post = await r.serve("https://aadhar.sh/no-such-page", { method: "POST", body: "x" });
    assert.equal(await post.text(), "", "a POST 404 keeps the asset layer's body");
    const cal = await r.serve("https://cal.aadhar.sh/Reading/");
    assert.equal(cal.status, 404, "cal.aadhar.sh is not redirected into the site's pages");
    assert.equal(await cal.text(), "not found");
    assert.equal(cal.headers.get("link"), null);
  } finally {
    _resetSitemap();
  }
});

test("exact routes win first, then the prefix table in routes.ts's order", async () => {
  const r = rig();
  const answered = async (path) => {
    r.calls.length = 0;
    await r.route(`https://aadhar.sh${path}`);
    return r.ids()[0] ?? "static";
  };
  // each pair is a path two rows could claim, and the row that must win
  const cases = [
    ["/images/manifest.json", "/images/manifest.json"], // exact before "/images/<index>.json"
    ["/images/meta/XT500010.json", "/images/meta/<stem>.json"], // before "/images/<index>.json"
    ["/images/exif.json", "/images/<index>.json"],
    ["/images/full/XT500010.jpg", "/images/full/<key>"], // R2 originals before the thumbnail clamp
    ["/images/XT500010.jpg", "/images/<thumb>"],
    ["/rn.md", "/rn.md"], // exact before "/<page>.md"
    ["/garage.md", "/<page>.md"],
    ["/serendipity/app.src.js", "/serendipity/<path>"], // before "/<path>.src.<ext>"
    ["/garage/horizon.src.html", "/<path>.src.<ext>"], // before "/garage/<page>"
    ["/garage/dyno", "/garage/dyno"], // exact before "/garage/<page>"
    ["/garage/horizon", "/garage/<page>"],
    ["/.well-known/api-catalog", "/.well-known/api-catalog"], // exact before "/.well-known/<card>"
    ["/.well-known/ard.json", "/.well-known/<card>"],
    ["/a/nav.0123abcd.js", "/a/<asset>"],
    ["/a/nav.0123abcd.js.br", "static"], // the twin itself stays a plain asset
    ["/robots.txt", "static"],
  ];
  for (const [path, want] of cases) assert.equal(await answered(path), want, `${path} must be answered by ${want}`);
  // the control: /garage/dyno matches a prefix too, so only exact-first explains the row above
  assert.ok(PREFIX_ROUTES.find((p) => p.label === "/garage/<page>")?.match("/garage/dyno"));
});

test("album pages route from the registry, and the slashed twin redirects", async () => {
  const albums = Object.values(ALBUMS);
  // The registry has been empty since /cota-wec left on 2026-10-07, so the loop
  // below covers whichever album comes next. Until then the registry still
  // decides the allowlist the other way: an album it no longer names is a path
  // nothing claims, which verify-routes.ts's 404 row checks end to end.
  const r = rig();
  for (const album of albums) {
    r.calls.length = 0;
    await r.route(`https://aadhar.sh${albumPath(album)}`);
    assert.deepEqual(r.ids(), [`album:${album.slug}`]);
    const twin = await r.route(`https://aadhar.sh${albumPath(album)}/`);
    assert.equal(twin.status, 301);
    assert.equal(twin.headers.get("location"), `https://aadhar.sh${albumPath(album)}`);
    assert.ok(EXACT_PATHS.includes(albumPath(album)) && EXACT_PATHS.includes(`${albumPath(album)}/`), "the allowlist claims what the dispatcher answers");
  }
});

test("self-dispatch is armed on the routes routes.ts marks, and on no other", async () => {
  assert.equal(SELF_FETCH_PATHS.size, 10, "nine /lens routes and /mcp read this origin in-process");
  const r = rig();
  await r.route("https://aadhar.sh/lens");
  await r.route("https://aadhar.sh/reading");
  const [lens, reading] = r.calls;
  assert.equal(typeof lens.env.SELF_FETCH, "function", "/lens reads this origin through SELF_FETCH");
  assert.equal(reading.env.SELF_FETCH, undefined, "the control: a route that never self-dispatches gets the env it was given");

  // the inner dispatch: routed once, marked so it cannot re-arm, body left readable
  r.calls.length = 0;
  const inner = await lens.env.SELF_FETCH(new Request("https://aadhar.sh/lens/fetch"));
  assert.equal(inner.status, 200);
  assert.equal(r.calls[0].id, "/lens/fetch");
  assert.equal(r.calls[0].env.SELF_FETCH, null, "the inner dispatch is not armed again, so a lens pointed at itself cannot recurse");
  assert.equal(r.calls[0].env.IDENTITY_BODY, true, "an in-process dispatch has no transport to undo an encoding");
  assert.ok(inner.headers.get("content-security-policy"), "the self-dispatched response carries the headers a wire response would");
});

test("every Workers Cache path is a real route, and the predicate reads that set", () => {
  const routed = (path) => EXACT_PATHS.includes(path) || PREFIX_ROUTES.some((p) => p.match(path));
  for (const path of CACHEABLE_PATHS) assert.ok(routed(path), `${path} is admitted to Workers Cache but no route serves it`);
  assert.equal(routed("/definitely-not-a-route"), false, "the control: the check can fail");

  const get = (url) => new Request(url, { headers: { accept: "text/html" } });
  assert.equal(edgeCacheableAt(get("https://aadhar.sh/")), true);
  assert.equal(edgeCacheableAt(get("https://aadhar.sh/hit")), false, "a write is never fronted by the cache");
  assert.equal(edgeCacheableAt(get("https://cal.aadhar.sh/reading")), false, "the cache answers before the host check, so it bails off the canonical host");
});

test("a route with no handler fails at isolate init rather than serving static", () => {
  const { exact, prefix, ...rest } = fakeHandlers();
  assert.doesNotThrow(() => createDispatch({ ...rest, exact, prefix }), "the control: a complete table builds");
  const { "/hit": _hit, ...withoutHit } = exact;
  // @ts-expect-error a table missing /hit, planted: the types forbid it, and this checks the runtime does too
  assert.throws(() => createDispatch({ ...rest, prefix, exact: withoutHit }), /no handler for \/hit/);
  const { "/a/<asset>": _shell, ...withoutShell } = prefix;
  // @ts-expect-error a table missing /a/<asset>, planted for the same reason
  assert.throws(() => createDispatch({ ...rest, exact, prefix: withoutShell }), /no handler for \/a\/<asset>/);
});

// The routes that answer more than GET and HEAD. A new one has to argue for
// itself here, because a route that declares nothing refuses every write.
const API_READ = "GET, HEAD, OPTIONS";
const ANSWERS: Record<string, string> = {
  "/ledger/vitals": "POST",
  "/pixel-peeper/runs": "POST",
  // radar is the one terminal program whose input this server can't produce
  "/radar": "GET, HEAD, POST",
  "/radar.txt": "GET, HEAD, POST",
  "/rn/set": "GET, HEAD, POST",
  "/guestbook": "GET, HEAD, POST",
  "/ask": "GET, HEAD, POST, OPTIONS",
  "/search.json": API_READ,
  "/photos/query.json": API_READ,
  "/lens/fetch": API_READ,
  "/lens/compare.json": API_READ,
  "/lens/census.json": API_READ,
  "/rn/tracks": API_READ,
  "/around/json": API_READ,
  "/around/changes.json": API_READ,
  "/coffee/availability.json": API_READ,
  "/ledger.json": API_READ,
  "/images/manifest.json": API_READ,
  "/resume.json": API_READ,
};
// Routes whose module answers every method itself, by path or prefix probe.
const OWN_METHODS = ["/mcp", "/webmention", "/terminal", "/terminal/", "/terminal/finger", "/coffee", "/serendipity"];

test("every route refuses a method it doesn't answer before its handler runs", async () => {
  const paths = [...EXACT_PATHS, ...PREFIX_ROUTES.map((p) => p.probe)];
  for (const path of [...Object.keys(ANSWERS), ...OWN_METHODS]) assert.ok(paths.includes(path), `${path} is in the table but no route serves it`);

  for (const path of paths) {
    const r = rig();
    const refused = await r.route(`https://aadhar.sh${path}`, { method: "DELETE" });
    if (OWN_METHODS.includes(path)) {
      assert.equal(r.calls.length, 1, `${path}'s module answers its own methods, so DELETE reaches it`);
      continue;
    }
    const allow = ANSWERS[path] ?? "GET, HEAD";
    assert.equal(refused.status, 405, `${path} answered DELETE with ${refused.status}`);
    assert.equal(refused.headers.get("allow"), allow, `${path}'s Allow`);
    const body = await refused.json();
    assert.equal(body.code, "method_not_allowed");
    assert.deepEqual(body.allow, allow.split(", "), `${path}'s body names the methods its Allow does`);
    assert.deepEqual(r.ids(), [], `${path}'s handler ran on a method it doesn't answer`);

    // the control: the first method it answers reaches the handler
    await r.route(`https://aadhar.sh${path}`, { method: allow.split(", ")[0] });
    assert.equal(r.calls.length, 1, `${path} refused ${allow.split(", ")[0]}, which it answers`);
  }
});

test("a documented API path takes its methods from the API contract and declares none in routes.ts", () => {
  for (const path of EXACT_PATHS) {
    if (apiMethods(path)) assert.equal(EXACT_METHODS.has(path), false, `${path} declares methods the API contract overrides`);
  }
  assert.deepEqual(apiMethods("/ask"), ["GET", "HEAD", "POST", "OPTIONS"]);
  assert.equal(apiMethods("/reading"), null, "the control: a page is off the API");
});

// noteEra() tags each request an MCP server parses; the log line is what makes
// that tag readable over a window (contract-mcp-era-is-recorded-per-request).
test("the per-request log line carries the MCP era, and only on MCP requests", async () => {
  const handlers = fakeHandlers();
  const dispatch = createDispatch({ ...handlers, exact: { ...handlers.exact, "/mcp": (request, env) => handleSiteMcp(request, env, context()) } });

  const env: any = { ASSETS: { fetch: async () => new Response("", { status: 404 }) } };
  const ctx = { waitUntil() {}, passThroughOnException() {} };
  const lines: any[] = [];
  const log = console.log;
  console.log = (line) => lines.push(line);
  try {
    const initialize = {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "old-client" } },
    };
    await dispatch.serveWorkerRequest(new Request("https://aadhar.sh/mcp", { method: "POST", body: JSON.stringify(initialize) }), env, ctx);
    await dispatch.serveWorkerRequest(new Request("https://aadhar.sh/reading"), env, ctx);
  } finally {
    console.log = log;
  }
  const [mcp, page] = lines.map((l) => JSON.parse(l));
  assert.equal(mcp.p, "/mcp");
  assert.equal(mcp.mcp, "legacy");
  assert.equal(mcp.mv, "2025-06-18");
  assert.equal(mcp.mc, "old-client");
  // the control: a request no MCP server parsed carries no era at all
  assert.equal(page.p, "/reading");
  assert.equal("mcp" in page, false);
});

// serveWorkerRequest hands route() and every handler the URL it parsed, so a
// handler that rewrites it (routeIndexHtml sets pathname to "/" to build its
// redirect) must not move the path the post-route steps read.
test("a handler that rewrites its URL leaves the log line's path alone", async () => {
  const rewrite = (_request, _env, _ctx, url) => {
    url.pathname = "/elsewhere";
    return html("moved");
  };
  const r = rig({ exact: { ...fakeHandlers().exact, "/index.html": rewrite } });
  const lines: any[] = [];
  const log = console.log;
  console.log = (line) => lines.push(line);
  try {
    await r.serve("https://aadhar.sh/index.html");
    await r.serve("https://aadhar.sh/reading");
  } finally {
    console.log = log;
  }
  assert.deepEqual(
    lines.map((l) => JSON.parse(l).p),
    ["/index.html", "/reading"],
  );
});

// The entry parses request.url once and hands the URL down (index.ts fetch ->
// serveWorkerRequest -> route -> handler). Each parse it saves is ~0.4us of V8
// CPU on every request (measured 2026-11-03, node 22).
test("a request handed its URL is not parsed again on the way to its handler", async () => {
  let seen: URL | null = null;
  const r = rig({ exact: { ...fakeHandlers().exact, "/reading": (_request, _env, _ctx, url) => ((seen = url), html("reading")) } });
  // Built before the counter goes in: node's Request constructor parses through
  // the global URL, and only dispatch's own parses are under test.
  const bare = new Request("https://aadhar.sh/reading");
  const request = new Request("https://aadhar.sh/reading");
  const url = new URL(request.url);
  const Real = globalThis.URL;
  let parses = 0;
  globalThis.URL = class extends Real {
    constructor(input: string | URL, base?: string | URL) {
      super(input, base);
      parses++;
    }
  };
  try {
    await r.dispatch.serveWorkerRequest(bare, r.env, r.ctx); // the control: no URL handed over, so dispatch parses one
    const control = parses;
    parses = 0;
    await r.dispatch.serveWorkerRequest(request, r.env, r.ctx, url);
    assert.equal(control, 1, "the counter has to see dispatch's own parse, or the zero below proves nothing");
    assert.equal(parses, 0);
  } finally {
    globalThis.URL = Real;
  }
  assert.equal(seen, url, "the handler gets the entry's URL object itself");
});

// A throw used to fall through to Cloudflare's generic error page. It answers
// 500 in the caller's format now, still behind the security headers, and the
// error reaches console.error, which is what Workers Issues counts.
test("a handler that throws answers 500 in the caller's format, and the error is logged", async () => {
  const boom = () => {
    throw new Error("boom");
  };
  const r = rig({ exact: { ...fakeHandlers().exact, "/reading": boom } });
  const logged: any[] = [];
  const realError = console.error;
  console.error = (...args: any[]) => logged.push(args);
  try {
    const page = await r.serve("https://aadhar.sh/reading", { headers: { accept: "text/html,*/*;q=0.8", "cf-ray": "8f00test-EWR" } });
    assert.equal(page.status, 500);
    assert.equal(page.headers.get("content-type"), "text/html; charset=utf-8");
    assert.equal(page.headers.get("cache-control"), "no-store");
    assert.ok(page.headers.get("content-security-policy"), "the security headers still apply");
    const body = await page.text();
    assert.match(body, /The page cannot be displayed/);
    assert.match(body, /8f00test-EWR/, "the ray is the reference a visitor can quote");
    assert.match(body, /<meta name="robots" content="noindex">/);

    const json = await r.serve("https://aadhar.sh/reading", { headers: { accept: "application/json" } });
    assert.equal(json.status, 500);
    const error = await json.json();
    assert.equal(error.code, "internal_error");
    assert.equal(error.status, 500);

    const text = await r.serve("https://aadhar.sh/reading");
    assert.equal(text.status, 500);
    assert.match(text.headers.get("content-type") || "", /^text\/plain/);

    assert.equal(logged.length, 3, "every throw is logged");
    assert.ok(
      logged.every((args) => args.some((a) => a instanceof Error && a.message === "boom")),
      "with the error itself",
    );
    assert.equal(logged[0][0], "HTTP 500 from GET route /reading: threw", "and the route that threw");
  } finally {
    console.error = realError;
  }
  // the control: a handler that doesn't throw is untouched
  const ok = await rig().serve("https://aadhar.sh/reading");
  assert.equal(ok.status, 200);
});

// Workers Issues alerts carry no route or ray (site 1947, 2092, 2177). Every
// 5xx is console.errored with the route template and the handler's reason, so
// Issues titles its error-log issue with them, and the log line carries the
// ray. The message holds no ray or raw path: Issues groups error logs by text.
test("a 5xx logs its route, reason and ray, and a 200 logs none of them", async () => {
  const pool = new Error("D1_ERROR: daily read limit");
  const refuse = (request) => {
    noteFailure(request, "pool_read_threw", pool);
    return new Response("down", { status: 503 });
  };
  const bare = () => new Response("bad gateway", { status: 502 });
  const r = rig({
    exact: { ...fakeHandlers().exact, "/reading": refuse },
    prefix: { ...fakeHandlers().prefix, "/serendipity/<path>": bare },
  });
  const errors: any[][] = [];
  const lines: any[] = [];
  const realError = console.error;
  const realLog = console.log;
  console.error = (...args: any[]) => errors.push(args);
  console.log = (line) => lines.push(JSON.parse(line));
  try {
    await r.serve("https://aadhar.sh/reading", { headers: { "cf-ray": "a6677581cd89a424-EWR" } });
    await r.serve("https://aadhar.sh/serendipity/events.html");
    await r.serve("https://aadhar.sh/lens/shot");
  } finally {
    console.error = realError;
    console.log = realLog;
  }
  assert.deepEqual(errors, [["HTTP 503 from GET route /reading: pool_read_threw", pool], ["HTTP 502 from GET route /serendipity/<path>"]]);
  assert.deepEqual(
    lines.map((l) => [l.p, l.s, l.rt, l.why, l.ray]),
    [
      ["/reading", 503, "/reading", "pool_read_threw", "a6677581cd89a424-EWR"],
      ["/serendipity/events.html", 502, "/serendipity/<path>", undefined, undefined],
      ["/lens/shot", 200, undefined, undefined, undefined],
    ],
  );
});

// ── route.aborted, recorded when the visitor hangs up ───────────────────────
// In production a hang-up cancels the handler, so `await handle()` never
// returns (20 of 20 hung-up /lens/fetch spans, 2026-11-28). The hang-up case
// here models that with a handler that never settles: the attribute has to be
// written by the abort listener or not at all.
function abortRig(handler: RouteHandler) {
  const spans: { name: string; attrs: Record<string, unknown> }[] = [];
  installTracing({
    enterSpan(name, fn) {
      const attrs: Record<string, unknown> = {};
      spans.push({ name, attrs });
      return fn({ setAttribute: (k, v) => (attrs[k] = v), end() {}, isTraced: true });
    },
  });
  const r = rig({ exact: { ...fakeHandlers().exact, "/lens/fetch": handler } });
  const attrs = () => spans.find((s) => s.name === "route /lens/fetch")?.attrs;
  return { r, attrs, spans };
}

test("a hang-up mid-handler records route.aborted true, and a finished request records false", async () => {
  try {
    const hung = abortRig(() => new Promise<Response>(() => {}));
    const visitor = new AbortController();
    void hung.r.route("https://aadhar.sh/lens/fetch?url=https://example.com/", { signal: visitor.signal });
    await Promise.resolve();
    assert.equal(hung.attrs()?.["route.aborted"], undefined, "nothing is recorded while the visitor is still waiting");
    visitor.abort();
    assert.equal(hung.attrs()?.["route.aborted"], true, "the listener records the hang-up though the handler never returns");

    // the control: the same route, run to the end, reads false
    const done = abortRig(() => html("done"));
    const response = await done.r.route("https://aadhar.sh/lens/fetch?url=https://example.com/", { signal: new AbortController().signal });
    assert.equal(response.status, 200);
    assert.equal(done.attrs()?.["route.aborted"], false);
  } finally {
    installTracing(null);
  }
});

test("route.self_fetch marks the dispatch a lens makes inside its own request, and not the lens", async () => {
  try {
    const lens = abortRig((_request, env) => env.SELF_FETCH?.(new Request("https://aadhar.sh/photos")) ?? html("not armed"));
    await lens.r.route("https://aadhar.sh/lens/fetch?url=https://aadhar.sh/photos");
    assert.deepEqual(
      lens.spans.map((s) => [s.name, s.attrs["route.self_fetch"]]),
      [
        ["route /lens/fetch", undefined],
        ["route /photos", true],
      ],
    );
  } finally {
    installTracing(null);
  }
});

test("a signal aborted before dispatch records route.aborted true, though no abort event fires", async () => {
  try {
    const gone = abortRig(() => html("late"));
    await gone.r.route("https://aadhar.sh/lens/fetch?url=https://example.com/", { signal: AbortSignal.abort() });
    assert.equal(gone.attrs()?.["route.aborted"], true);
  } finally {
    installTracing(null);
  }
});
