// ── routes remote probes only a preview with something new ──────────────────
// On a pull request, `routes remote` runs routes:check:remote with
// --unless-serving HEAD^1: it builds the base beside the merge and stops when
// every served byte matches (servedHash) and the diff leaves the rows and
// their checker alone (probeReason). Such a preview runs what production
// runs, so probing it can't tell the PR anything. This pins the reason and
// ci.yml's flag.
import { assert, test } from "./contract-shared.ts";
import { readFileSync } from "node:fs";
import { probeReason, stillStarting } from "../lib/changed-pages.ts";

test("identical bytes and untouched rows leave nothing to probe", () => {
  assert.equal(probeReason(["tools/controls.ts", "docs/GOTCHAS.md"], true), null);
  assert.equal(probeReason([], true), null);
});

test("different bytes, or a change to the rows or their job, probe the preview", () => {
  assert.equal(probeReason(["src/worker/lens.ts"], false), "the merge serves bytes its base doesn't");
  for (const own of ["tools/verify-routes.ts", "tools/check-routes-preview.ts", ".github/workflows/ci.yml"])
    assert.equal(probeReason(["docs/GOTCHAS.md", own], true), `${own} changed, which moves the probe itself`);
});

test("ci.yml passes --unless-serving HEAD^1 to the preview probe", () => {
  const ci = readFileSync(new URL("../../.github/workflows/ci.yml", import.meta.url), "utf8");
  const job = ci.slice(ci.indexOf("\n  routes-remote:\n"), ci.indexOf("\n  attest:\n"));
  assert.match(job, /\n {8}run: bun run routes:check:remote -- HEAD\^2 --wait 600 --unless-serving HEAD\^1\n/);
  assert.match(job, /\n {10}fetch-depth: 2\n/, "HEAD^1 and HEAD^2 need both parents of the merge commit");
});

// verify-routes's own lines, as #2331's preview printed them on 2026-12-19
// while it was still starting (1101 on every remote row).
const SIGNING = "PASS  200  /.well-known/http-message-signatures-directory";
const COLD = [
  SIGNING,
  'FAIL  500  /around/json   <- status 500!=200, ct "text/html"!^"application/json"',
  'FAIL  500  /photos   <- status 500!=200, missing marker "handwritten worker"',
  'FAIL  500  /images/full/L1000069_3.jxl   <- status 500!=200, ct "text/html"!^"image/jxl"',
  "4 routes, 3 hard failure(s).",
].join("\n");

test("a run whose only hard failures are 5xx reads as a preview still starting", () => {
  assert.equal(stillStarting(COLD), true);
  assert.equal(stillStarting(`${SIGNING}\nFAIL  503  /photos   <- status 503!=200`), true);
});

test("a passing run, or any failure a running version gave, reads as settled", () => {
  assert.equal(stillStarting(`${SIGNING}\n4 routes, 0 hard failure(s).`), false);
  assert.equal(stillStarting(`${COLD}\nFAIL  404  /photos   <- status 404!=200`), false);
  assert.equal(stillStarting(`${SIGNING}\nFAIL  200  /photos   <- missing marker "handwritten worker"`), false);
  assert.equal(stillStarting(`${SIGNING}\nflaky 503  /lens/shot?url=https://example.com`), false);
});
