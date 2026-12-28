// ── cpu-sweep times the reading list production renders ─────────────────────
// tools/cpu-sweep.ts seeds RN_KV from tools/fixtures/cpu-sweep/kv.json so that
// /reading/list.html renders its 120 links instead of the 550-byte "couldn't
// reach Curius" fallback. If the keys move or the payload stops parsing as a
// list, the route quietly falls back and the sweep times the wrong render
// again, with nothing red. This holds the fixture to the keys the Worker reads
// and to the full render.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { CURIUS_CACHE_KEY, renderReadingList } from "../reading.ts";
import { HN_MAP_KEY, readHnMap } from "../reading-hn.ts";

const seed = JSON.parse(readFileSync(new URL("../../../tools/fixtures/cpu-sweep/kv.json", import.meta.url), "utf8"));

test("the sweep's KV fixture sits under the keys the reading list reads", () => {
  assert.deepEqual(Object.keys(seed), ["RN_KV"]);
  assert.deepEqual(Object.keys(seed.RN_KV), [CURIUS_CACHE_KEY, HN_MAP_KEY]);
});

test("the sweep's KV fixture renders the full list, not the fallback", () => {
  const out = String(renderReadingList(seed.RN_KV[CURIUS_CACHE_KEY], readHnMap(seed.RN_KV[HN_MAP_KEY])));
  assert.ok(
    out.startsWith(
      '<div class="rd-bar">120 links &middot; 83 discussed on Hacker News &middot; last synced 2026-11-28 &middot; source: Curius, via AadharshBot</div>',
    ),
    out.slice(0, 200),
  );
  assert.equal(out.match(/<div class="rd-item">/g)?.length, 120);
  assert.equal(out.length, 85245);
});
