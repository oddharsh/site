// The Worker's own fetch(), which reader.test.ts never calls: the rate-limit
// headers are built here. Until 2026-12-26 production sent
// `ratelimit-policy: "undefined";q=undefined;w=60`, because a refactor (#1586)
// changed the header functions' arguments and the only test matched this
// file's source text.
import test from "node:test";
import assert from "node:assert/strict";
import worker from "../src/index.ts";
import { routeFetch } from "../../tools/lib/fetch-routes.ts";

const PAGE = "https://example.com/article";
const get = (success: boolean) =>
  worker.fetch(new Request(`https://aadhar.sh/lens/read?url=${encodeURIComponent(PAGE)}`), { READER_RL: { limit: async () => ({ success }) } });

test("a served read names the reader policy and its quota", async () => {
  using _fetch = routeFetch({
    [PAGE]: () =>
      new Response(`<!doctype html><title>T</title><article><h1>T</h1><p>${"A sentence of article text. ".repeat(40)}</p></article>`, {
        headers: { "content-type": "text/html" },
      }),
  });
  const response = await get(true);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("ratelimit-policy"), '"reader";q=10;w=60');
  assert.equal(response.headers.get("retry-after"), null, "only a refusal says when to retry");
});

test("a refused read says when to retry, under the same policy", async () => {
  const response = await get(false);
  assert.equal(response.status, 429);
  assert.equal(response.headers.get("ratelimit-policy"), '"reader";q=10;w=60');
  assert.equal(response.headers.get("ratelimit"), '"reader";r=0;t=60');
  assert.equal(response.headers.get("retry-after"), "60");
});
