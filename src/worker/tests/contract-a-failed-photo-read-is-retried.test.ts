// ── an isolate never keeps a failed photo read ──────────────────────────────
// Until 2027-01-01 a failed read was memoised as an empty map, so every photo
// that isolate served went without its alt text, histogram and blur hash until
// the isolate died.
import { assert, test } from "../../../tools/tests/contract-shared.ts";
import { _resetPhotoCaches, getAltMap, getHistogramMap, getThumbHashes } from "../photos.ts";

const FAILURES: Record<string, () => Response> = {
  "a throw": () => {
    throw new Error("assets down");
  },
  "a 503": () => new Response("down", { status: 503 }),
  "bad JSON": () => new Response("<html>"),
};

test("a failed read answers empty for that request, and a good one is read once", async () => {
  for (const [what, fail] of Object.entries(FAILURES)) {
    for (const read of [getAltMap, getHistogramMap, getThumbHashes]) {
      _resetPhotoCaches();
      let reads = 0;
      const env = { ASSETS: { fetch: async () => (++reads === 1 ? fail() : Response.json({ A: "a blue car" })) } };
      assert.deepEqual(await read(env), {}, `${read.name}, ${what}`);
      assert.deepEqual(await read(env), { A: "a blue car" }, `${read.name} after ${what}`);
      await read(env);
      assert.equal(reads, 2, `${read.name} keeps the good read`);
    }
  }
  _resetPhotoCaches();
});
