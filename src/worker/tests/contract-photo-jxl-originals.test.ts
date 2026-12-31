// ── originals in R2 are JPEG XL ─────────────────────────────────────
// Every full-resolution original is a lossless JPEG XL transcode of the JPEG it
// replaced (the 2026-10 move, `git show 95cf5b06:tools/photos/migrate-originals.ts`; add-photos.sh for new photos),
// and R2 keeps only the .jxl. These pin the parts a visitor depends on: the
// index's shape, the 301 that keeps every old .jpg link working, and the
// route's content type.
import { runInNewContext } from "node:vm";
import { assert, readFile, ROOT, test } from "../../../tools/tests/contract-shared.ts";
import { browserJavaScript } from "../../../tools/lib/browser-source.ts";
import { renderPhotoSlots } from "../lib/photo-grid.ts";
import { servePhotoFromR2 } from "../photos.ts";

const index: Record<string, { full: string; jpeg?: string }> = JSON.parse(await readFile(new URL("src/worker/photo-index.json", ROOT), "utf8"));

test("an original is its stem's JPEG or JPEG XL, and only a migrated one names a retired JPEG", () => {
  // 165 entries on 2026-10-14, every one migrated. An emptied index, or a writer
  // that stopped recording `jpeg`, would otherwise run the checks below on
  // nothing and drop the redirects they guard without a word.
  const entries = Object.values(index);
  assert.ok(entries.length >= 150, `only ${entries.length} photos in photo-index.json`);
  assert.ok(
    entries.some((entry) => entry.jpeg !== undefined),
    "no entry names a retired JPEG, so the migrated half below checks nothing",
  );
  for (const [stem, entry] of Object.entries(index)) {
    assert.match(entry.full, /\.(jpe?g|jxl)$/i, `${stem}: an original is a JPEG or its lossless JPEG XL`);
    assert.equal(entry.full.replace(/\.[^.]+$/, ""), stem, `${stem}: the key is the stem's`);
    if (entry.jpeg === undefined) continue;
    assert.match(entry.full, /\.jxl$/, `${stem}: only a JPEG XL original replaced a JPEG`);
    assert.match(entry.jpeg, /\.jpe?g$/i, `${stem}: the retired key is a JPEG`);
    assert.equal(entry.jpeg.replace(/\.[^.]+$/, ""), stem, `${stem}: the retired key is the stem's`);
  }
});

// Node has no Cache API; the route only needs a cache that always misses.

async function serve(
  path: string,
  {
    get = async () => null,
    head = async () => null,
  }: { get?: (key: string, opts?: any) => Promise<object | null>; head?: (key: string) => Promise<object | null> } = {},
  headers: Record<string, string> = {},
) {
  const g = globalThis as any;
  const had = g.caches;
  g.caches ??= { default: { match: async () => undefined, put: async () => {} } };
  const asked: any[] = [];
  const env = {
    PHOTOS_R2: {
      get: async (key, opts) => {
        asked.push(["get", key]);
        return get(key, opts);
      },
      head: async (key) => {
        asked.push(["head", key]);
        return head(key);
      },
    },
  };
  try {
    const res = await servePhotoFromR2(new Request(`https://aadhar.sh/images/full/${path}`, { headers }), env, { waitUntil() {} });
    return { res, asked };
  } finally {
    if (had === undefined) delete g.caches;
  }
}
const object = (body) => ({ body, size: body.length, httpEtag: '"e"', httpMetadata: {}, writeHttpMetadata() {} });

test("a migrated photo's old JPEG URL answers 301 to its JPEG XL from the index, without asking R2", async () => {
  const moved = Object.values(index).filter((e) => e.jpeg);
  assert.ok(moved.length > 0, "the index records at least one migrated original");
  const { full, jpeg } = moved[0];
  const { res, asked } = await serve(jpeg!);
  assert.equal(res.status, 301);
  assert.equal(res.headers.get("location"), `https://aadhar.sh/images/full/${full}`);
  assert.deepEqual(asked, [], "the index answers from module memory");
  // Control: the .jxl itself is served, not redirected again.
  const direct = await serve(full, { get: async () => object("jxl") });
  assert.equal(direct.res.status, 200);
});

test("a JPEG deleted before its move deploys falls back to the .jxl beside it", async () => {
  // Between deleting a JPEG from R2 and the deploy that records the
  // move, production's index still names the JPEG, so R2 misses.
  const { res, asked } = await serve("X9.JPG", { head: async (key) => (key === "X9.jxl" ? {} : null) });
  assert.equal(res.status, 301);
  assert.equal(res.headers.get("location"), "https://aadhar.sh/images/full/X9.jxl");
  assert.deepEqual(asked, [
    ["get", "X9.JPG"],
    ["head", "X9.jxl"],
  ]);
  // Controls: no .jxl either is a plain 404, and a JPEG still in R2 is served.
  assert.equal((await serve("X9.JPG")).res.status, 404);
  const present = await serve("X9.jpg", { get: async () => object("jpeg") });
  assert.equal(present.res.status, 200);
  assert.equal(present.res.headers.get("content-type"), "image/jpeg");
  // A miss on a non-JPEG key asks for no fallback.
  assert.deepEqual((await serve("X9.png")).asked, [["get", "X9.png"]]);
});

test("the original's route serves a .jxl key as image/jxl", async () => {
  const { res, asked } = await serve("X1.jxl", { get: async () => object("jxl") });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("content-type"), "image/jxl", "an upload without a type still names its format");
  assert.deepEqual(asked, [["get", "X1.jxl"]]);
  // Control: an unknown extension is refused before R2 is asked.
  const refused = await serve("X1.jxlz");
  assert.equal(refused.res.status, 404);
  assert.deepEqual(refused.asked, []);
});

test("a matching If-None-Match answers 304 from the body-less object R2 returns", async () => {
  // R2 answers a failed precondition with the object's metadata and no body,
  // and keeps null for a missing key. Reading null as "matched" served a 200
  // with zero bytes, marked immutable for a year.
  const r2 = {
    get: async (_key, opts) => {
      const { body, ...meta } = object("jxl");
      return opts?.onlyIf?.etagDoesNotMatch === "e" ? meta : { body, ...meta };
    },
  };
  for (const tag of ['"e"', 'W/"e"']) {
    const { res, asked } = await serve("X1.jxl", r2, { "if-none-match": tag });
    assert.equal(res.status, 304, `${tag} matches the stored etag`);
    assert.equal(await res.text(), "");
    assert.equal(res.headers.get("etag"), '"e"');
    assert.equal(res.headers.get("cache-control"), "public, max-age=31536000, immutable", "the 304 repeats the 200's freshness");
    assert.deepEqual(asked, [["get", "X1.jxl"]], "get's own answer settles it, with no head()");
  }
  // Controls: a stale etag gets the whole original, and a missing key is
  // still a 404 under the same header.
  const stale = await serve("X1.jxl", r2, { "if-none-match": '"old"' });
  assert.equal(stale.res.status, 200);
  assert.equal(await stale.res.text(), "jxl");
  assert.equal(stale.res.headers.get("content-length"), "3");
  assert.equal((await serve("X2.jxl", {}, { "if-none-match": '"e"' })).res.status, 404);
});

test("x-photo-cache marks the inner tier only where Workers Cache won't store the mark (gotcha 100)", async () => {
  // Workers Cache stores this route's whole response for a clean-URL GET, so a
  // mark stamped there repeats on every front-tier HIT: production answered
  // `x-photo-cache: miss` from cf-cache-status HIT at age 500+ s (2026-10-24).
  const g = globalThis as any;
  const had = g.caches;
  const stored = new Map<string, Response>();
  g.caches = {
    default: {
      match: async (req: Request) => stored.get(req.url)?.clone(),
      put: async (req: Request, res: Response) => void stored.set(req.url, res),
    },
  };
  const r2 = { get: async () => object("jxl") };
  try {
    for (const [path, miss, hit] of [
      ["X1.jxl", null, null],
      ["X2.jxl?probe=1", "miss", "hit"],
    ] as const) {
      const first = await serve(path, r2);
      assert.equal(first.res.headers.get("x-photo-cache"), miss, `${path} first read`);
      assert.deepEqual(first.asked, [["get", path.replace(/\?.*/, "")]], `${path} first read goes to R2`);
      const again = await serve(path, r2);
      assert.equal(again.res.headers.get("x-photo-cache"), hit, `${path} repeat read`);
      assert.deepEqual(again.asked, [], `${path} repeat read is a caches.default hit`);
      assert.equal(await again.res.text(), "jxl");
    }
  } finally {
    g.caches = had;
    if (had === undefined) delete g.caches;
  }
});

test("the homepage photo tooltip names the original's real extension, not a hardcoded .jpg", async () => {
  const source = browserJavaScript(await readFile(new URL("src/client/tooltip.ts", ROOT), "utf8"), "src/client/tooltip.ts");
  // Strip the browser ESM import/export so the shipped module runs directly in
  // vm against a minimal hoist/DOM fixture, with no mocked build logic.
  const runnable = source.replace(/^\s*import\s+\{[^}]+\}\s+from\s+["']\/hoist\.js["'];?/m, "").replace(/\bexport\s+function\s+start\b/, "function start");
  const captured: ((target: any) => string)[] = [];
  const fetches: string[] = [];
  const ctx: Record<string, any> = {
    createHoist: (opts: { contentFor: (target: any) => string }) => {
      captured.push(opts.contentFor);
      return { active: () => null, show: () => {}, showAnchored: () => {} };
    },
    hoverCapable: () => true,
    ANCHOR_OK: false,
    document: {
      readyState: "complete",
      getElementById: (id: string) => (id === "xp-tooltip" ? {} : null),
      querySelector: () => null,
    },
    window: {},
    fetch: (url: string) => {
      fetches.push(url);
      return new Promise(() => {});
    },
    setTimeout: () => 0,
    MutationObserver: class {
      observe() {}
    },
  };
  runInNewContext(`${runnable}\nstart();`, ctx, { filename: "tooltip.ts" });
  const contentFor = captured[0];
  assert.ok(contentFor, "tooltip.ts registers its contentFor builder with createHoist");

  // Take a real rendered tile from photo-index.json so data-full and href match
  // what renderPhotoSlots ships to the homepage.
  const [stem, entry] = Object.entries(index)[0];
  const tileHtml = renderPhotoSlots(
    [{ stem, full: entry.full, thumb_small: `/i/${stem}-400.aaaaaaaa.avif`, thumb_avif: `/i/${stem}.aaaaaaaa.avif`, size: 1234, uploaded: null }],
    {},
    { deferred: false },
  ).html;
  const dataFull = /data-full="([^"]+)"/.exec(tileHtml)?.[1];
  const href = /href="([^"]+)"/.exec(tileHtml)?.[1];
  assert.ok(dataFull && href);
  assert.equal(dataFull, entry.full);

  const slot = (dataset: Record<string, string>, link = "") => ({
    dataset,
    href: link,
    matches: (sel: string) => sel === ".photos a",
  });

  const jxlHeader = /<div class="header"><span>([^<]+)<\/span>/.exec(contentFor(slot({ full: dataFull }, `https://aadhar.sh${href}`)))?.[1];
  assert.equal(jxlHeader, entry.full, "a .jxl tile's hover card names its .jxl filename");
  assert.equal(fetches[0], `/images/meta/${encodeURIComponent(stem)}.json?mv=8`, "EXIF lookup still keys by the extensionless stem");

  // A JPEG original (not yet migrated) still renders as .jpg, and an href-only
  // tile falls back to the URL basename rather than hardcoding .jpg.
  const jpgHeader = /<div class="header"><span>([^<]+)<\/span>/.exec(contentFor(slot({ full: "IMG_0001.jpg" })))?.[1];
  assert.equal(jpgHeader, "IMG_0001.jpg");
  const hrefHeader = /<div class="header"><span>([^<]+)<\/span>/.exec(contentFor(slot({}, "https://aadhar.sh/images/full/X2.jxl?v=1")))?.[1];
  assert.equal(hrefHeader, "X2.jxl");
  assert.equal(contentFor(slot({})), "", "an unhydrated placeholder tile without filename suppresses the tooltip");
});
