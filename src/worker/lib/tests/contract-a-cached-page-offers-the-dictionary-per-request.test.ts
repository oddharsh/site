// gotcha 139: Workers Cache keys a CachedPages response on its path alone, so a
// hit served the dictionary Link decision of whichever request filled that
// colo's copy. On 2026-12-11 `/` answered `cf-cache-status: HIT` with the same
// link state for `Sec-Fetch-Site: none`, `same-origin` and `cross-site`.
//
// index.ts can't load under bun (gotcha 16), so this models the cache the way
// production behaves: one stored response per path, filled by the first
// request, returned unchanged to every later one. The default entrypoint
// passes that response through withDictionaryOffer with the CURRENT request.
import { offersDictionary, withDictionaryOffer } from "../security.ts";
import { assert, test } from "../../../../tools/tests/contract-shared.ts";

const DICTIONARY = "/a/page-family.4a5bcf69.dict";
const DICTIONARY_LINK = `<${DICTIONARY}>; rel="compression-dictionary"`;
const PRELOAD_LINK = "</a/shell.1a2b3c4d.css>; rel=preload; as=style";

const visit = (site: string | null) => {
  const headers: Record<string, string> = {};
  if (site !== null) headers["sec-fetch-site"] = site;
  return new Request("https://aadhar.sh/", { headers });
};

// What the dispatcher stamps on a miss: the shell preload, plus the dictionary
// when this request earns it.
const fill = (request: Request) =>
  withDictionaryOffer(
    new Response("<!doctype html>", { headers: { "content-type": "text/html; charset=utf-8", link: PRELOAD_LINK } }),
    offersDictionary(request),
    DICTIONARY,
  );

const edgeCache = () => {
  const stored = new Map<string, Response>();
  return async (request: Request) => {
    const path = new URL(request.url).pathname;
    const hit = stored.get(path) ?? fill(request);
    stored.set(path, hit);
    return withDictionaryOffer(hit.clone(), offersDictionary(request), DICTIONARY);
  };
};

test("a cached page follows the current request's Sec-Fetch-Site, whoever filled it", async () => {
  const landedFirst = edgeCache();
  assert.equal((await landedFirst(visit("none"))).headers.get("link"), PRELOAD_LINK);
  assert.equal((await landedFirst(visit("same-origin"))).headers.get("link"), `${PRELOAD_LINK}, ${DICTIONARY_LINK}`);
  assert.equal((await landedFirst(visit("cross-site"))).headers.get("link"), PRELOAD_LINK);
  assert.equal((await landedFirst(visit(null))).headers.get("link"), `${PRELOAD_LINK}, ${DICTIONARY_LINK}`);

  const continuedFirst = edgeCache();
  assert.equal((await continuedFirst(visit("same-origin"))).headers.get("link"), `${PRELOAD_LINK}, ${DICTIONARY_LINK}`);
  assert.equal((await continuedFirst(visit("none"))).headers.get("link"), PRELOAD_LINK);
  assert.equal((await continuedFirst(visit("cross-site"))).headers.get("link"), PRELOAD_LINK);
});

test("stripping the only Link entry removes the header, and a response already right is returned as-is", () => {
  const offered = new Response("<!doctype html>", { headers: { "content-type": "text/html", link: DICTIONARY_LINK } });
  assert.equal(withDictionaryOffer(offered, false, DICTIONARY).headers.has("link"), false);
  assert.equal(withDictionaryOffer(offered, true, DICTIONARY), offered);
});

test("a response that isn't HTML keeps its Link header", () => {
  const json = new Response("{}", { headers: { "content-type": "application/json", link: DICTIONARY_LINK } });
  assert.equal(withDictionaryOffer(json, false, DICTIONARY).headers.get("link"), DICTIONARY_LINK);
  const html = new Response("<!doctype html>", { headers: { "content-type": "text/html", link: DICTIONARY_LINK } });
  assert.equal(withDictionaryOffer(html, false, DICTIONARY).headers.has("link"), false);
});
