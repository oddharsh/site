import { assert, test } from "./contract-shared.ts";
import { codecCosts, deliveryQueries, readiness, speculationCosts } from "../delivery-report.ts";
test("delivery reports use sampled weights, preserve unknown paint, and restrict codec comparisons to like traffic", () => {
  const q = deliveryQueries(7);
  assert.match(q.codecs, /blob15='both'/);
  assert.match(q.codecs, /blob11='network'/);
  assert.match(q.codecs, /blob5='family'/);
  assert.match(q.readiness, /blob13='yes'/);
  assert.throws(() => deliveryQueries(0));
  const [r] = codecCosts([{ n: 10, samples: 5, bytes: 2000, raw: 4000, download: 11, headers: 30, p75ms: 2, paint: 0, paints: 0 }]);
  assert.equal(r.avgDownloadMs, 1.1);
  assert.equal(r.avgPaintMs, null);
  assert.equal(r.avgBytes, 200);
  assert.equal(
    readiness([
      { n: 9, samples: 2, held: "family" },
      { n: 3, samples: 3, held: "other" },
    ])[0].readyPct,
    75,
  );
});
test("only comparable speculative transfers with complete sizes have an unused byte estimate", () => {
  const proposal = { kind: "proposal", n: 4, bytes: 100, measured: 4, trigger: "prefetch" };
  const view = { kind: "view", n: 2, bytes: 60, visibleBytesKnown: 2, trigger: "prefetch" };
  assert.equal(speculationCosts([proposal, view])[0].estimatedUnusedBytes, 40);
  assert.equal(speculationCosts([proposal, { ...view, trigger: "prerender" }]).length, 2);
  for (const rows of [[{ ...proposal, measured: 3 }, view], [proposal, { ...view, n: 5 }], [proposal, { ...view, visibleBytesKnown: 1 }], [view]]) {
    assert.equal(speculationCosts(rows)[0].estimatedUnusedBytes, null);
  }
});
