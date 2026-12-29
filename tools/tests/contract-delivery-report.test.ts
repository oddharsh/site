import { assert, test } from "./contract-shared.ts";
import { compareArms, codecCosts, deliveryQueries, readiness, speculationCosts } from "../delivery-report.ts";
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

test("trial compares assignment within each page, release, engine and device and keeps fallbacks", () => {
  const q = deliveryQueries(7);
  assert.match(q.trial, /blob17 AS arm/);
  assert.doesNotMatch(q.trial, /blob7/);
  const dcb = {
    dest: "/",
    build: "a",
    engine: "chromium",
    device: "mobile",
    arm: "dcb",
    samples: 40,
    n: 40,
    download: 80,
    headers: 400,
    squares: 5800,
    bytes: 8000,
    paint: 0,
    paints: 0,
  };
  const dcz = { ...dcb, arm: "dcz", download: 40, squares: 4880, bytes: 12000 };
  const [result] = compareArms([dcb, dcz]);
  assert.equal(result.status, "descriptive");
  assert.ok("deltaMs" in result);
  assert.equal(result.deltaMs, 1);
  assert.equal(result.deltaBytes, -100);
  assert.equal(result.deltaPaintMs, null);
  for (const key of ["dest", "device", "build", "engine"])
    assert.deepEqual(
      compareArms([dcb, { ...dcz, [key]: "other" }]).map((r) => r.status),
      ["unpaired", "unpaired"],
    );
  assert.equal(compareArms([dcb, { ...dcz, samples: 20 }])[0].status, "sampled");
  assert.equal(compareArms([dcb, { ...dcz, samples: 10, n: 10 }])[0].status, "sparse");
});
