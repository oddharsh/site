// ── static text assets ship their q11 twin ───────────────────────────────────
import { ROOT, assert, readFile, readdir, test } from "../../../tools/tests/contract-shared.ts";
import { existsSync } from "node:fs";
import { brotliCompressSync, brotliDecompressSync } from "node:zlib";
import { servePrecompressedAsset, serveStaticPage } from "../lib/assets.ts";
import { claimedByWorker } from "../routes.ts";
import { configText } from "../../../tools/tests/contract-config.ts";
import { q11 } from "../../../tools/check-q11.ts";

// The Worker entry parses a request's URL once and hands it down; these stand in for it.
const textTwinAt = (request: Request, env, opts?) => servePrecompressedAsset(request, env, new URL(request.url), opts);

// Every hashed /a/ asset reaches the client at EXACTLY its q11 size, and every
// text asset without a twin reached it 12-24% larger, because the edge
// compresses on the fly at roughly brotli q4 (measured 2026-08-31: local q4
// reproduces production's wire size almost byte for byte). build.ts now writes
// a q11 twin for 241 static text files and servePrecompressedAsset hands it
// over. Three things can quietly undo that, and each has its own test here:
// a twin that does not decode to the file it stands beside, a twin written for
// a path the Worker never sees (built, uploaded, never served, which is how the
// section indexes shipped 16% fat in July), and a serving path that drops a
// header _headers put on the plain URL.

const BUILT = new URL(".build/public/", ROOT);
const needsBuild = !existsSync(BUILT) && "needs a built tree: bun run build";

// Twins of the /a/ shell and of the pages have their own steps and their own
// tests; this file covers the third kind only.
async function textTwins() {
  const all = await readdir(BUILT, { recursive: true });
  return all.filter((f) => f.endsWith(".br") && !f.startsWith("a/") && !f.endsWith(".html.br"));
}

test("every text twin decodes to the bytes beside it, and is smaller", { skip: needsBuild }, async () => {
  const twins = await textTwins();
  // Same floor build.ts carries: a walk that matched nothing would otherwise
  // pass this test with zero assertions.
  assert.ok(twins.length >= 200, `expected 200+ text twins (241 on 2026-08-31), found ${twins.length}`);
  for (const rel of twins) {
    const twin = await readFile(new URL(rel, BUILT));
    const plain = await readFile(new URL(rel.slice(0, -3), BUILT));
    assert.ok(brotliDecompressSync(twin).equals(plain), `${rel} does not decode to ${rel.slice(0, -3)}`);
    assert.ok(twin.length < plain.length, `${rel} is not smaller than the file it compresses`);
  }
});

// The allowlist is read from the projected config (what wrangler is handed) and
// matched by routes.ts's claimedByWorker, the one reader of its globs.
const jsoncStringArray = (src, key) => {
  const block = (src.match(new RegExp(`"${key}"\\s*:\\s*\\[([\\s\\S]*?)\\]`)) || [, ""])[1];
  return [...block.replace(/\/\/[^\n]*/g, "").matchAll(/"([^"]+)"/g)].map((m) => m[1]);
};

test("every text twin sits on a path the Worker claims", { skip: needsBuild }, async () => {
  const twins = (await textTwins()).map((rel) => `/${rel.slice(0, -3)}`);
  const config = "cloudflare.config.ts";
  const allow = jsoncStringArray(await configText(config), "run_worker_first");
  assert.ok(allow.length >= 60, `${config}: scanned only ${allow.length} run_worker_first entries; the reader has lost the allowlist`);
  const covered = claimedByWorker(allow);
  const dead = twins.filter((p) => !covered(p));
  assert.deepEqual(
    dead,
    [],
    `${config}: ${dead.length} twin(s) on paths the asset layer answers directly, so they are uploaded and never served: ${dead.slice(0, 5).join(", ")}`,
  );
  // THE CONVERSE CONTROL. The build's walk is a declared set of routable globs,
  // deliberately not "every text file", and this is what proves the restriction
  // is real: two static text files the allowlist does not reach must have NO twin.
  // If somebody widens the walk without adding a rule, the assertion above goes
  // red; if somebody adds a rule without widening the walk, this one stays green
  // and the file is simply left at edge quality, which is the safe direction.
  // bimi.svg rather than a section icon since 2026-09-26: the icons got a rule
  // and a twin ("q11 everywhere"). robots.txt stays untwinned on purpose, as
  // q11:check's live control.
  for (const unroutable of ["bimi.svg", "robots.txt"]) {
    assert.ok(existsSync(new URL(unroutable, BUILT)), `${unroutable} should be staged; the control needs a real file`);
    assert.ok(!existsSync(new URL(`${unroutable}.br`, BUILT)), `${unroutable} has a twin but no run_worker_first rule reaches it`);
  }
});

// Local workerd types .md with a charset on its own and production doesn't
// (gotcha 141), so a local boot can't go red here. This reads the rule instead;
// verify-routes.ts checks the header itself against a preview.
test("one _headers rule types every Markdown file, charset included", async () => {
  const lines = (await readFile(new URL("public/_headers", ROOT), "utf8")).split("\n");
  const typed: string[][] = [];
  let pattern = "";
  for (const line of lines) {
    if (line.startsWith("/")) pattern = line.trim();
    const type = line.match(/^\s+Content-Type:\s*(.+)$/i)?.[1];
    if (type && (pattern.endsWith(".md") || pattern.endsWith("*"))) typed.push([pattern, type]);
  }
  assert.deepEqual(typed, [["/*.md", "text/markdown; charset=utf-8"]]);
});

// Gotcha 117: serving assertions must run even when no build has been staged.
// ── the serving path, against a fake asset layer ─────────────────────────────
// What _headers says about the PLAIN URL is what a visitor must get, with only
// the three bytes-on-the-wire corrections applied. The fake below answers the
// plain path with a type and a cache-control the .br path does not carry, which
// is precisely the shape /garage/feed.xml and /llms.txt have in production.
const PLAIN = Buffer.from("<rss><channel><title>garage</title></channel></rss>");
const TWIN = brotliCompressSync(PLAIN);
function fakeEnv(overrides: Record<string, any> = {}) {
  return {
    ...overrides,
    ASSETS: {
      async fetch(input) {
        const req = input instanceof Request ? input : new Request(input);
        const path = new URL(req.url).pathname;
        if (path === "/garage/feed.xml") {
          return new Response(PLAIN, {
            headers: {
              "content-type": "application/rss+xml; charset=utf-8",
              "cache-control": "public, max-age=2592000, s-maxage=2592000",
              "content-length": String(PLAIN.length),
              "etag": '"feed-v3"',
            },
          });
        }
        if (path === "/garage/feed.xml.br" && !overrides.noTwin) {
          const headers = {
            "content-type": "application/octet-stream",
            "content-length": String(TWIN.length),
            "etag": '"feed-v3-br-file"',
          };
          // The "already encoded" case: an asset layer that gzipped the .br file.
          if (overrides.twinEncoded) headers["content-encoding"] = "br";
          return new Response(TWIN, { headers });
        }
        return new Response("not found", { status: 404 });
      },
    },
  };
}
const get = (headers: Record<string, any> = {}, method = "GET") => new Request("https://aadhar.sh/garage/feed.xml", { method, headers });

test("the build stages the AV2 decoder and its smaller, byte-exact twin", { skip: needsBuild }, async () => {
  const dir = "garage/av2/";
  const wasm = (await readdir(new URL(dir, BUILT))).find((name) => /^av2dec\.[a-f0-9]{8}\.wasm$/.test(name));
  assert.ok(wasm, "the build must stage the AV2 decoder");
  const plain = await readFile(new URL(`${dir}${wasm}`, BUILT));
  const twin = await readFile(new URL(`${dir}${wasm}.br`, BUILT));
  assert.ok(brotliDecompressSync(twin).equals(plain));
  assert.ok(twin.length < plain.length);
});

// The controls job has no build. Its serving guard must exercise the real
// decoder through an in-memory asset layer even in that clean checkout.
test("the AV2 decoder takes the static-page extension path with its WASM type and immutable policy", async () => {
  const dir = "public/garage/av2/";
  const wasm = (await readdir(new URL(dir, ROOT))).find((name) => /^av2dec\.[a-f0-9]{8}\.wasm$/.test(name));
  assert.ok(wasm, "the repository must contain the AV2 decoder");
  const path = `/garage/av2/${wasm}`;
  const plain = await readFile(new URL(`${dir}${wasm}`, ROOT));
  const twin = q11(plain);
  // validate, because workerd refuses WebAssembly.compile on bytes ("Wasm code
  // generation disallowed by embedder") and this test also runs in test:workerd.
  assert.ok(WebAssembly.validate(brotliDecompressSync(twin)), "the twin decodes to a valid module");
  const env = {
    ASSETS: {
      async fetch(req: Request) {
        const compressed = new URL(req.url).pathname.endsWith(".br");
        return new Response(req.method === "HEAD" ? null : new Uint8Array(compressed ? twin : plain), {
          headers: {
            "content-type": compressed ? "application/octet-stream" : "application/wasm",
            "cache-control": "public, max-age=31536000, immutable",
            "content-length": String(compressed ? twin.length : plain.length),
            etag: '"decoder"',
          },
        });
      },
    },
  };
  const request = new Request(`https://aadhar.sh${path}`);
  const res = await serveStaticPage(request, env, new URL(request.url));
  assert.equal(res.headers.get("content-type"), "application/wasm");
  assert.equal(res.headers.get("cache-control"), "public, max-age=31536000, immutable");
  assert.equal(res.headers.get("content-encoding"), "br", "decoder must use its q11 twin");
  assert.ok(Buffer.from(await res.arrayBuffer()).equals(twin));
  for (const request of [
    new Request(`https://aadhar.sh${path}`, { method: "HEAD" }),
    new Request(`https://aadhar.sh${path}`, { headers: { range: "bytes=0-7" } }),
  ]) {
    const res = await serveStaticPage(request, env, new URL(request.url));
    assert.equal(res.headers.get("content-encoding"), null, "HEAD and Range keep the asset layer's handling");
    await res.body?.cancel();
  }
});

test("headers come from the plain asset and the body from the twin", async () => {
  const res = await textTwinAt(get(), fakeEnv());
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("content-type"), "application/rss+xml; charset=utf-8", "_headers' type on the plain path must survive");
  assert.equal(res.headers.get("cache-control"), "public, max-age=2592000, s-maxage=2592000", "_headers' cache rule on the plain path must survive");
  assert.equal(res.headers.get("content-encoding"), "br");
  assert.equal(res.headers.get("content-length"), String(TWIN.length), "length must describe the twin, not the plain body");
  assert.match(res.headers.get("vary") || "", /accept-encoding/);
  assert.equal(res.headers.get("etag"), 'W/"feed-v3-br"', "the plain asset's strong tag is weakened and marked, never the .br file's own");
  const body = Buffer.from(await res.arrayBuffer());
  assert.ok(body.equals(TWIN), "the body must be the twin's bytes, untouched");
});

test("a twin-marked validator revalidates to 304", async () => {
  const res = await textTwinAt(get({ "if-none-match": 'W/"feed-v3-br"' }), fakeEnv());
  assert.equal(res.status, 304);
});

test("caller headers win, the way routeImagesMetadata relies on", async () => {
  const res = await textTwinAt(get(), fakeEnv(), { headers: { "cache-control": "public, max-age=60" } });
  assert.equal(res.headers.get("cache-control"), "public, max-age=60");
  assert.equal(res.headers.get("content-encoding"), "br");
});

test("every failure path lands on the plain asset, untouched", async () => {
  const cases = [
    ["twin missing", get(), fakeEnv({ noTwin: true })],
    ["twin already encoded by the layer", get(), fakeEnv({ twinEncoded: true })],
    ["in-process caller (IDENTITY_BODY)", get(), fakeEnv({ IDENTITY_BODY: true })],
    ["not a GET", get({}, "POST"), fakeEnv()],
  ] as const;
  for (const [label, req, env] of cases) {
    const res = await textTwinAt(req, env);
    assert.equal(res.status, 200, label);
    assert.equal(res.headers.get("content-encoding"), null, `${label}: must not claim an encoding it did not apply`);
    assert.equal(res.headers.get("content-type"), "application/rss+xml; charset=utf-8", label);
    assert.ok(Buffer.from(await res.arrayBuffer()).equals(PLAIN), `${label}: body must be the plain bytes`);
  }
});

test("a type the build does not twin never takes the path", async () => {
  const env = fakeEnv();
  const asked: any[] = [];
  const inner = env.ASSETS.fetch.bind(env.ASSETS);
  env.ASSETS.fetch = async (input) => {
    asked.push(new URL(input instanceof Request ? input.url : input).pathname);
    return inner(input);
  };
  const res = await textTwinAt(new Request("https://aadhar.sh/garage/photo.avif"), env);
  assert.deepEqual(asked, ["/garage/photo.avif"], "an .avif must go straight to the asset layer without a twin lookup");
  assert.equal(res.status, 404, "the asset layer's own answer comes back");
  // The same spy on a feed, which the build does twin, sees the .br lookup.
  asked.length = 0;
  await textTwinAt(get(), env);
  assert.ok(asked.includes("/garage/feed.xml.br"), `a feed asks for its twin: ${asked.join(", ")}`);
});
