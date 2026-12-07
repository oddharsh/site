// ── routes remote probes only a preview with something new ──────────────────
// On a pull request, `routes remote` runs routes:check:remote with
// --unless-serving HEAD^1: it builds the base beside the merge and stops when
// every served byte matches (servedHash) and the diff leaves the rows and
// their checker alone (probeReason). Such a preview runs what production
// runs, so probing it can't tell the PR anything. This pins the reason and
// ci.yml's flag.
import { assert, test } from "./contract-shared.ts";
import { readFileSync } from "node:fs";
import { probeReason } from "../lib/changed-pages.ts";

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
