// ── /a/page-family.<hash8>.dict: a new family dictionary arrives as a delta ──
// Chrome fetches the dictionary a page links with rel="compression-dictionary" as
// Sec-Fetch-Dest: empty (Chrome 159 and Canary 162, measured 2026-12-20). So the
// family offer names "" beside "document", which lets a browser holding the old
// family dictionary send its hash on that fetch, and the build has a delta of the
// new dictionary against the old one waiting under /ad/.
import { createHash } from "node:crypto";
import { assert, test } from "../../../../tools/tests/contract-shared.ts";
import { PAGE_FAMILY_MATCH } from "../assets.ts";

const FAMILY = "/a/page-family.0123abcd.dict";
const HELD = Buffer.from("the family dictionary this browser already holds");
const TAG = createHash("sha256").update(HELD).digest().toString("hex");
const AVAILABLE = `:${createHash("sha256").update(HELD).digest("base64")}:`;
const OFFER = `match="${PAGE_FAMILY_MATCH}", match-dest=("document" "")`;

function fakeAssets() {
  const files = new Map([
    [FAMILY, "plain family"],
    [`${FAMILY}.br`, "brotli family"],
    [`/ad/page-family.0123abcd.${TAG}.dcz`, "the family delta"],
  ]);
  return {
    fetch: async (request) => {
      const path = new URL(request.url).pathname;
      return files.has(path)
        ? new Response(files.get(path), { status: 200, headers: { "cache-control": "public, max-age=31536000, immutable" } })
        : new Response("missing", { status: 404 });
    },
  };
}

async function serve(headers: Record<string, string> = {}) {
  const { servePrecompressedShell } = await import("../assets.ts");
  const request = new Request(`https://aadhar.sh${FAMILY}`, { headers });
  const res = await servePrecompressedShell(request, { ASSETS: fakeAssets() }, new URL(request.url));
  return { res, body: await res.text() };
}

test("a browser holding the previous family dictionary gets the new one as dcz", async () => {
  const { res, body } = await serve({ "accept-encoding": "br, dcz", "available-dictionary": AVAILABLE });
  assert.equal(res.headers.get("content-encoding"), "dcz");
  assert.equal(body, "the family delta");
  assert.equal(res.headers.get("content-type"), "application/octet-stream");
  assert.equal(res.headers.get("vary"), "accept-encoding, available-dictionary");
  assert.equal(res.headers.get("use-as-dictionary"), OFFER);
  assert.equal(res.headers.get("priority"), "u=7");
});

test("a browser with no family dictionary gets the br twin, still offering it for documents and fetches", async () => {
  const { res, body } = await serve();
  assert.equal(res.headers.get("content-encoding"), "br");
  assert.equal(body, "brotli family");
  assert.equal(res.headers.get("use-as-dictionary"), OFFER);
  assert.equal(res.headers.get("priority"), "u=7");
  assert.equal(res.headers.get("cdn-cache-control"), null);
});

test("an unknown dictionary falls through to the br twin and keeps shared caches out", async () => {
  const other = `:${createHash("sha256").update("some other dictionary").digest("base64")}:`;
  const { res, body } = await serve({ "accept-encoding": "br, dcz", "available-dictionary": other });
  assert.equal(res.headers.get("content-encoding"), "br");
  assert.equal(body, "brotli family");
  assert.match(res.headers.get("vary") ?? "", /available-dictionary/);
  assert.equal(res.headers.get("cdn-cache-control"), "no-store");
});
