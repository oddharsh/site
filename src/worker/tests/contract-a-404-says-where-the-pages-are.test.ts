// ── a 404 gets one more look (src/worker/lib/not-found.ts) ───────────────────
// Each deterministic rule is pinned with the Location it sends, and so is what
// must NOT be answered: a capability this site does not serve stays 404, a
// probe gets no suggestions, and a handler's own 404 body is left alone. The
// route oracle covers the same rules end to end through workerd.
import { existsSync } from "node:fs";
import { assert, test } from "../../../tools/tests/contract-shared.ts";
import { OPENAPI_PATH, openApiDocument } from "../lib/openapi.ts";
import { EXACT_PATHS } from "../routes.ts";
import { HASHED_ASSETS } from "../lib/shell-assets.ts";
import { _resetPhotoCaches } from "../photos.ts";
import {
  DISCOVERY_ALIASES,
  MISS_LINKS,
  _resetSitemap,
  callerClass,
  canonicalPage,
  countMiss,
  missBucket,
  missPage,
  nearestPages,
  recoverNotFound,
  sitemapPaths,
} from "../lib/not-found.ts";

const SITEMAP = `<?xml version="1.0"?><urlset>
  ${["/", "/garage", "/garage/resample", "/garage/masonry", "/garage/encoding", "/lwe", "/lwe/fhe", "/writing", "/writing/colophon"]
    .map((p) => `<url><loc>https://aadhar.sh${p}</loc></url>`)
    .join("")}</urlset>`;

/**
 * An ASSETS binding serving a sitemap, a hashes.json and whatever else is listed.
 *
 *
 * */
function env(files: Record<string, Response> = {}) {
  _resetSitemap();
  _resetPhotoCaches();
  const served = {
    "/sitemap.xml": new Response(SITEMAP),
    "/images/hashes.json": Response.json({ XT500010: { a: "aaaaaaaa", j: "jjjjjjjj", s: "ssssssss", x: "xxxxxxxx" } }),
    ...files,
  };
  return {
    ASSETS: {
      async fetch(input) {
        const path = new URL(input instanceof Request ? input.url : input).pathname;
        const r = served[path];
        return r ? r.clone() : new Response("", { status: 404 });
      },
    },
  };
}

const empty404 = () => new Response("", { status: 404 });

const get: (path: string, init?: RequestInit) => Request = (path, init): Request => new Request(`https://aadhar.sh${path}`, init);

const recover: (path: string, e?: any, init?: RequestInit, response?: Response) => ReturnType<typeof recoverNotFound> = (
  path,
  e = env(),
  init,
  response = empty404(),
): ReturnType<typeof recoverNotFound> => recoverNotFound(get(path, init), e, response);

test("a superseded /a/ hash answers with the current one", async () => {
  Object.assign(HASHED_ASSETS, { "icons.svg": "/a/icons.11111111.svg" });
  try {
    const r = await recover("/a/icons.cd1fc133.svg");
    assert.equal(r.response.status, 301);
    assert.equal(r.response.headers.get("location"), "https://aadhar.sh/a/icons.11111111.svg");
    assert.equal(r.response.headers.get("cache-control"), "no-store", "the target moves with the release, so nobody may remember it");
    assert.equal(r.outcome, "redirect:stale-asset");
    assert.equal((await recover("/a/icons.11111111.svg")).response.status, 404, "the current hash never redirects to itself");
    assert.equal((await recover("/a/nothing.22222222.js")).response.status, 404, "a name the build never made is a plain miss");
  } finally {
    delete HASHED_ASSETS["icons.svg"];
  }
});

test("a superseded /i/ photo tile answers with the same tier's current hash", async () => {
  const cases = {
    "/i/XT500010.0000aaaa.avif": "/i/XT500010.aaaaaaaa.avif",
    "/i/XT500010.0000aaaa.jpg": "/i/XT500010.jjjjjjjj.jpg",
    "/i/XT500010-400.0000aaaa.avif": "/i/XT500010-400.ssssssss.avif",
    "/i/XT500010-200.0000aaaa.avif": "/i/XT500010-200.xxxxxxxx.avif",
  };
  for (const [from, to] of Object.entries(cases)) {
    const r = await recover(from);
    assert.equal(r.response.headers.get("location"), `https://aadhar.sh${to}`, from);
  }
  assert.equal((await recover("/i/NOPE.0000aaaa.avif")).response.status, 404, "an unknown stem stays a miss");
});

test("share cards, terminal tools and MCP card probes go where the thing actually is", async () => {
  const withCard = env({ "/og/garage-pqc.jpg": new Response("jpg") });
  assert.equal((await recover("/og/garage-pqc.png", withCard)).response.headers.get("location"), "https://aadhar.sh/og/garage-pqc.jpg");
  assert.equal((await recover("/og/nope.png", withCard)).response.status, 404, "only a card that exists as .jpg is redirected");

  const text = (await recover("/finger.md")).response.headers;
  assert.equal(text.get("location"), "https://aadhar.sh/finger.txt");
  assert.equal(text.get("cache-control"), "public, max-age=86400", "an address that never moves may be remembered for a day");
  assert.equal((await recover("/writing.md")).response.status, 404, "only a registered text-frame tool maps .md to .txt");

  for (const [from, to] of Object.entries(DISCOVERY_ALIASES)) {
    assert.equal((await recover(from)).response.headers.get("location"), `https://aadhar.sh${to}`, from);
  }
  for (const to of new Set(Object.values(DISCOVERY_ALIASES))) {
    // /openapi.json is written by build.ts from lib/public-api.ts, /developers is
    // a Worker route; every other target is a file in public/
    assert.ok(to === OPENAPI_PATH || EXACT_PATHS.includes(to) || existsSync(`public${to}`), `an alias may only point at something this site serves: ${to}`);
  }
  for (const honest of ["/openapi.yaml", "/.well-known/ai-plugin.json", "/.well-known/x402", "/.well-known/agents.json"]) {
    assert.equal((await recover(honest)).response.status, 404, `${honest} names a capability this site does not serve`);
  }
});

test("the sitemap is the authority for the easy fixes, and the query survives", async () => {
  const pages = ["/garage", "/garage/resample", "/writing/colophon"];
  assert.equal(canonicalPage("/Garage/Resample/", pages), "/garage/resample");
  assert.equal(canonicalPage("/writing/colophon.html", pages), "/writing/colophon");
  assert.equal(canonicalPage("/garage/index.html", pages), "/garage");
  assert.equal(canonicalPage("/garage/resample", pages), null, "a page already spelled right is not a fix");
  const r = await recover("/Garage/Resample?ref=hn");
  assert.equal(r.response.headers.get("location"), "https://aadhar.sh/garage/resample?ref=hn");
  assert.equal(r.outcome, "redirect:canonical-page");
});

test("an empty 404 names the closest pages in its own section, and the sitemap", async () => {
  const r = await recover("/garage/resampe");
  assert.equal(r.response.status, 404);
  assert.equal(r.outcome, "404:suggested");
  assert.match(r.response.headers.get("content-type") || "", /^text\/plain/);
  assert.equal(r.response.headers.get("link"), MISS_LINKS);
  const body = await r.response.text();
  assert.match(body, /^404 Not Found: \/garage\/resampe/);
  assert.match(body, /Closest pages in \/garage:\n {2}\/garage\/resample\n/, "the typo's sibling first");
  assert.ok(!body.includes("/lwe/fhe"), "suggestions stay inside the section");
  assert.match(body, /Section index: \/garage/);
  assert.match(body, /\/sitemap\.xml/);

  assert.deepEqual(
    nearestPages("/zzzzzz-qqqq", ["/garage", "/garage/resample"]),
    { section: null, pages: [] },
    "an unrelated guess is not offered a near miss",
  );

  const clamped = new Response("not found", { status: 404, headers: { "content-type": "text/plain; charset=utf-8" } });
  assert.match(
    await (await recover("/garage/resampe", env(), undefined, clamped)).response.text(),
    /Closest pages in \/garage/,
    'the clamp\'s generic "not found" is rewritten like an empty body',
  );

  const head = await recover("/garage/resampe", env(), { method: "HEAD" });
  assert.equal(head.response.status, 404);
  assert.equal(await head.response.text(), "", "HEAD carries no body");
});

test("a miss under /.well-known/ is answered without reading the sitemap", async () => {
  const e = env();
  const read: string[] = [];
  const counted = {
    ASSETS: {
      fetch(input: string) {
        read.push(input);
        return e.ASSETS.fetch(input);
      },
    },
  };
  const card = await recover("/.well-known/agent.json", counted);
  assert.deepEqual([card.response.status, card.bucket, card.outcome], [404, "discovery", "404"]);
  assert.deepEqual(read, []);
  await recover("/garage/resampe", counted);
  assert.deepEqual(read, ["https://assets.local/sitemap.xml"], "the control: a page-shaped miss reads it");
});

test("an agent that asks for Markdown gets the same 404 as Markdown", async () => {
  const md = await recover("/garage/resampe", env(), { headers: { accept: "text/markdown, text/html, */*" } });
  assert.equal(md.response.status, 404, "the status never changes with the body");
  assert.equal(md.response.headers.get("content-type"), "text/markdown; charset=utf-8");
  assert.equal(md.response.headers.get("vary"), "accept");
  assert.equal(md.response.headers.get("link"), MISS_LINKS);
  const body = await md.response.text();
  assert.match(body, /^# 404 Not Found\n\n`\/garage\/resampe` is not a page on aadhar\.sh\./);
  assert.match(body, /## Closest pages in \/garage\n\n- \[\/garage\/resample\]\(https:\/\/aadhar\.sh\/garage\/resample\)\n/);
  assert.match(body, /Section index: \[\/garage\]\(https:\/\/aadhar\.sh\/garage\)/);
  assert.match(body, /- \[\/llms\.txt\]\(https:\/\/aadhar\.sh\/llms\.txt\)/);
  assert.match(body, /- \[\/sitemap\.xml\]\(https:\/\/aadhar\.sh\/sitemap\.xml\)/);

  const bare = await (await recover("/zzzzzz-qqqq", env(), { headers: { accept: "text/markdown" } })).response.text();
  assert.ok(!bare.includes("Closest pages"), "no near miss, no section for it");
  assert.match(bare, /## Where the pages are/);

  const probe = await recover("/.env", env(), { headers: { accept: "text/markdown" } });
  assert.ok(!(await probe.response.text()).includes("Closest pages"), "a probe is still offered no pages");

  for (const accept of ["*/*", "text/markdown;q=0"]) {
    const r = await recover("/garage/resampe", env(), { headers: { accept } });
    assert.match(r.response.headers.get("content-type") || "", /^text\/plain/, `${accept} keeps plain text`);
  }
  for (const accept of ["text/html,application/xhtml+xml,*/*;q=0.8", "text/html, text/markdown;q=0.5"]) {
    const r = await recover("/garage/resampe", env(), { headers: { accept } });
    assert.match(r.response.headers.get("content-type") || "", /^text\/html/, `${accept} gets the page`);
  }

  const head = await recover("/garage/resampe", env(), { method: "HEAD", headers: { accept: "text/markdown" } });
  assert.equal(head.response.headers.get("content-type"), "text/markdown; charset=utf-8", "HEAD says what GET would send");
  assert.equal(await head.response.text(), "");

  const json = new Response('{"error":"not found"}', { status: 404, headers: { "content-type": "application/json" } });
  const kept = await recover("/serendipity/event/nope", env(), { headers: { accept: "text/markdown" } }, json);
  assert.equal(kept.response.headers.get("content-type"), "application/json", "a handler's own 404 is never rewritten");
});

test("a browser's 404 is a Luna window whose suggestions are links", async () => {
  const accept = "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8";
  const r = await recover("/garage/resampe", env(), { headers: { accept } });
  assert.equal(r.response.status, 404, "the status never changes with the body");
  assert.equal(r.outcome, "404:suggested");
  assert.equal(r.response.headers.get("content-type"), "text/html; charset=utf-8");
  assert.equal(r.response.headers.get("cache-control"), "no-store");
  assert.equal(r.response.headers.get("vary"), "accept");
  assert.ok((r.response.headers.get("link") || "").endsWith(MISS_LINKS), "the miss links ride after the shell preloads");
  const page = await r.response.text();
  assert.match(page, /^<!DOCTYPE html>/);
  assert.match(page, /<meta name="robots" content="noindex">/);
  assert.ok(!page.includes('rel="canonical"'), "a missing URL names nothing to canonicalize");
  assert.match(page, /<li><a href="\/garage\/resample">\/garage\/resample<\/a><\/li>/, "the typo's sibling is a link");
  assert.match(page, /<a href="\/garage">\/garage<\/a>/, "and so is its section");
  assert.match(page, /<a href="\/">The homepage<\/a>/);

  // The path is the visitor's own text, so it is escaped where it is printed.
  // Called directly: a request URL would percent-encode the brackets first and
  // make this pass without escaping anything.
  const hostile = await (await missPage("/<script>x</script>", { section: null, pages: [] })).text();
  assert.ok(!hostile.includes("<script>x</script>"), "the missing path is escaped");
  assert.ok(hostile.includes("&lt;script&gt;x&lt;/script&gt;"));

  const head = await recover("/garage/resampe", env(), { method: "HEAD", headers: { accept } });
  assert.equal(head.response.headers.get("content-type"), "text/html; charset=utf-8", "HEAD says what GET would send");
  assert.equal(await head.response.text(), "");
});

test("a probe gets the pointers and nothing else; a handler's own 404 keeps its body", async () => {
  const probe = await recover("/.env");
  assert.equal(probe.bucket, "probe");
  assert.equal(probe.outcome, "404");
  assert.ok(!(await probe.response.text()).includes("Closest pages"), "a vulnerability probe is offered no pages");

  const json = new Response('{"error":"not found"}', { status: 404, headers: { "content-type": "application/json" } });
  const kept = await recover("/serendipity/event/nope", env(), undefined, json);
  assert.equal(await kept.response.text(), '{"error":"not found"}');
  assert.equal(kept.response.headers.get("content-type"), "application/json");
  assert.match(kept.response.headers.get("link") || "", /rel="sitemap"/, "but it still points at the sitemap");
});

test("the counter records caller class, bucket and outcome for every miss", async () => {
  const points: any[] = [];
  const e = { ...env(), MISS_LEDGER: { writeDataPoint: (p) => points.push(p) } };
  const req = get("/garage/resampe", { headers: { "user-agent": "Mozilla/5.0 (compatible; ClaudeBot/1.0)" } });
  const miss = await recoverNotFound(req, e, empty404());
  countMiss(e, req, "/garage/resampe", miss);
  assert.deepEqual(points, [{ blobs: ["ai-crawler", "page", "404:suggested", "/garage/resampe", "aadhar.sh"], doubles: [1], indexes: ["page"] }]);
  // a preview version writes the same dataset, so its host has to tell it apart (gotcha 96)
  const preview = new Request("https://b945bb91-aadhar-sh.aadharsh2010.workers.dev/garage/resampe");
  countMiss(e, preview, "/garage/resampe", miss);
  assert.equal(points[1].blobs[4], "b945bb91-aadhar-sh.aadharsh2010.workers.dev");
  countMiss({}, req, "/x", miss); // no binding: nothing to write, and nothing thrown

  assert.equal(callerClass("curl/8.7.1"), "http-tool");
  assert.equal(callerClass("tphotobot/0.1 (+https://crawler.estidraft.com/bot)"), "other-bot");
  assert.equal(callerClass(""), "empty");
  assert.equal(missBucket("/a/icons.cd1fc133.svg"), "stale-asset");
  assert.equal(missBucket("/.well-known/ai-plugin.json"), "discovery");
  assert.equal(missBucket("/wp-admin/setup.php"), "probe");
});

test("a client that asks for JSON gets the Error object /openapi.json declares", async () => {
  const r = await recover("/garage/resampe", env(), { headers: { accept: "application/json" } });
  assert.equal(r.response.status, 404);
  assert.equal(r.response.headers.get("content-type"), "application/json; charset=utf-8");
  assert.equal(r.response.headers.get("vary"), "accept");
  const error = await r.response.json();
  assert.equal(error.ok, false);
  assert.equal(error.code, "not_found");
  assert.equal(error.status, 404);
  assert.match(error.error, /\/garage\/resampe/);
  assert.match(error.hint, /Did you mean \/garage\/resample\?/);
  assert.deepEqual(error.suggestions, ["https://aadhar.sh/garage/resample"]);
  assert.equal(error.docs, "https://aadhar.sh/developers");

  const bare = await (await recover("/zzzzzz-qqqq", env(), { headers: { accept: "application/json" } })).response.json();
  assert.equal(bare.suggestions, undefined, "no near miss, no suggestions key");
  assert.match(bare.hint, /\/openapi\.json/);

  const spec = JSON.parse(JSON.stringify(openApiDocument()));
  const declared = spec.components.schemas.Error;
  for (const key of Object.keys(bare)) assert.ok(key in declared.properties, `${key} is declared on Error`);
  for (const key of declared.required) assert.ok(key in bare, `${key} is required by Error`);

  const md = await recover("/garage/resampe", env(), { headers: { accept: "text/markdown, application/json" } });
  assert.match(md.response.headers.get("content-type") || "", /^text\/markdown/, "Markdown is checked first");
  for (const accept of ["*/*", "application/json;q=0"]) {
    const plain = await recover("/garage/resampe", env(), { headers: { accept } });
    assert.match(plain.response.headers.get("content-type") || "", /^text\/plain/, `${accept} keeps plain text`);
  }
  const browser = await recover("/garage/resampe", env(), { headers: { accept: "text/html,application/xhtml+xml,application/json;q=0.9" } });
  assert.match(browser.response.headers.get("content-type") || "", /^text\/html/, "HTML named first wins over JSON");
});

test("an API-shaped miss answers JSON unless the caller names HTML", async () => {
  // Whatever asked for /v1/users or /data.json will parse the body, and curl,
  // fetch() and most HTTP libraries send */* or nothing at all.
  for (const path of ["/v1/users", "/api/things", "/api", "/no-such-endpoint.json", "/V2/x"]) {
    for (const init of [undefined, { headers: { accept: "*/*" } }]) {
      const r = await recover(path, env(), init);
      assert.equal(r.response.status, 404);
      assert.equal(r.response.headers.get("content-type"), "application/json; charset=utf-8", `${path} with ${init ? "*/*" : "no Accept"}`);
      assert.equal((await r.response.json()).code, "not_found");
    }
  }
  // A browser names text/html and gets the page, and a page-shaped path stays
  // plain text: the controls that show the test can see the other branches.
  const browser = await recover("/v1/users", env(), { headers: { accept: "text/html,application/xhtml+xml,*/*;q=0.8" } });
  assert.match(browser.response.headers.get("content-type") || "", /^text\/html/, "a browser gets the HTML page");
  const page = await recover("/garage/resampe", env(), { headers: { accept: "*/*" } });
  assert.match(page.response.headers.get("content-type") || "", /^text\/plain/, "a page-shaped miss stays text");
  for (const notApi of ["/version1", "/apiary", "/v1x/y", "/notes.jsonl"]) {
    const r = await recover(notApi, env());
    assert.match(r.response.headers.get("content-type") || "", /^text\/plain/, `${notApi} is not API-shaped`);
  }
});

test("a sitemap read that fails is retried on the next miss, and a good one is read once", async () => {
  _resetSitemap();
  let fetches = 0;
  let up = false;
  const env = {
    ASSETS: {
      fetch: async () => {
        fetches++;
        if (!up) throw new Error("assets blip");
        return new Response(SITEMAP);
      },
    },
  };
  assert.deepEqual(await sitemapPaths(env), []);
  up = true;
  const [a, b] = await Promise.all([sitemapPaths(env), sitemapPaths(env)]);
  assert.deepEqual(a.slice(0, 3), ["/", "/garage", "/garage/resample"]);
  assert.equal(a, b);
  await sitemapPaths(env);
  assert.equal(fetches, 2, "one failed read, then one good read shared by every later caller");
});

// nearestPages stops an edit distance once a page cannot reach the 0.5 floor
// (2026-12-08). Stopping early must never change which pages are offered or
// their order, so the full table it replaced is kept here as the oracle.
function fullLikeness(a: string, b: string): number {
  const [x, y] = [a.toLowerCase(), b.toLowerCase()];
  const row = Array.from({ length: y.length + 1 }, (_, i) => i);
  for (let i = 1; i <= x.length; i++) {
    let prev = row[0];
    row[0] = i;
    for (let j = 1; j <= y.length; j++) {
      const cur = row[j];
      row[j] = Math.min(row[j] + 1, row[j - 1] + 1, prev + (x[i - 1] === y[j - 1] ? 0 : 1));
      prev = cur;
    }
  }
  const max = Math.max(x.length, y.length);
  return max ? 1 - row[y.length] / max : 1;
}
function oracleNearest(path: string, pages: readonly string[], limit = 3) {
  const parts = path
    .replace(/(?<!\/)\/+$/, "")
    .split("/")
    .filter(Boolean);
  const top = parts.length > 1 ? `/${parts[0]}` : null;
  const section = top && pages.includes(top) ? top : null;
  const pool = section ? pages.filter((p) => p.startsWith(`${section}/`)) : pages.filter((p) => p !== "/");
  const leaf = parts.at(-1) || "";
  const scored = pool
    .map((p) => ({ p, score: section ? fullLikeness(leaf, p.slice(section.length + 1)) : fullLikeness(path, p) }))
    .filter((s) => s.score >= 0.5)
    .sort((a, b) => b.score - a.score || (a.p < b.p ? -1 : a.p > b.p ? 1 : 0));
  return { section, pages: scored.slice(0, limit).map((s) => s.p) };
}

test("stopping the edit distance early offers the same pages, in the same order, as the full table", () => {
  // The floor is inclusive: half the letters wrong is still offered, one more is not.
  assert.deepEqual(nearestPages("/garage/abcd", ["/garage", "/garage/abxy"]), { section: "/garage", pages: ["/garage/abxy"] });
  assert.deepEqual(nearestPages("/garage/abcde", ["/garage", "/garage/abxyz"]), { section: "/garage", pages: [] });

  const pages = [...new Set(["/", ...EXACT_PATHS.filter((p) => p.startsWith("/") && !p.includes("*"))])];
  let seed = 7;
  const pick = (n: number) => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) % n;
  const letters = "abcdefghijklmnopqrstuvwxyz-/.ABZ09";
  const mutate = (s: string) => {
    const at = pick(s.length + 1);
    const c = letters[pick(letters.length)];
    const k = pick(4);
    return k === 0
      ? s.slice(0, at) + c + s.slice(at)
      : k === 1
        ? s.slice(0, at) + s.slice(at + 1)
        : k === 2
          ? s.slice(0, at) + c + s.slice(at + 1)
          : s.toUpperCase();
  };
  const paths = new Set(["/", "/this-page-does-not-exist", "/zzzzzz-qqqq", "/garage/x/y/z"]);
  for (const p of pages) {
    let q = p;
    for (let i = 0; i < 12; i++) paths.add("/" + (q = mutate(i % 4 ? q : p)).replace(/^\/+/, ""));
  }
  for (let i = 0; i < 500; i++) paths.add("/" + Array.from({ length: 1 + pick(30) }, () => letters[pick(letters.length)]).join(""));

  let offered = 0;
  for (const path of paths) {
    for (const limit of [1, 3, 10]) {
      const want = oracleNearest(path, pages, limit);
      assert.deepEqual(nearestPages(path, pages, limit), want, `${path} (limit ${limit})`);
      if (want.pages.length) offered++;
    }
  }
  assert.ok(pages.length > 50, `the route list shrank to ${pages.length}`);
  assert.ok(offered > paths.size, `only ${offered} of ${paths.size * 3} lookups offered a page, so the oracle compared mostly empty lists`);
});
