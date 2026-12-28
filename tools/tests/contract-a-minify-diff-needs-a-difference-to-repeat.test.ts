// ── the minify differential counts only a difference b's records repeat ─────
//
// `catch` asks whether the walk sees a planted bug, so a false difference
// there is the unsafe direction: it says the walk can see what it can't. With
// one mutant record, a reading that strayed in that record alone read as a
// catch, and the control minify-diff-walks-an-empty-event-pool went BLIND on
// 2 CI runs on 2026-12-04. A second record of b (--again) masks b's own noise
// the way the extra records of a mask a's.
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assert, test } from "./contract-shared.ts";

type Page = { path: string; steps: { step: string; dom: string }[]; console: string[]; errors: string[]; requests: string[] };

const clean: Page = {
  path: "/serendipity",
  steps: [
    { step: "load", dom: "<p>no events</p>" },
    { step: "click 0 button#.chip", dom: "<p>no events</p>" },
  ],
  console: ["error Failed to load resource: the server responded with a status of 503 ()"],
  errors: [],
  requests: ["GET /serendipity", "GET /serendipity/events.html"],
};

// A click that timed out once, the shape a loaded runner gives one record.
const strayStep: Page = { ...clean, steps: [clean.steps[0], { step: "click 0 failed", dom: "Timeout 1000ms exceeded." }, clean.steps[1]] };
// A control that detached before the walk read its label, so the label fell
// back to "gone" while the page itself looked the same.
const strayLabel: Page = { ...clean, steps: [clean.steps[0], { step: "click 0 gone", dom: clean.steps[1].dom }] };
// A snapshot taken before the page finished a repaint: same shape, one token off.
const strayToken: Page = { ...clean, steps: [clean.steps[0], { step: clean.steps[1].step, dom: "<p>loading</p>" }] };
const strayConsole: Page = { ...clean, console: [...clean.console, "error Failed to load resource: the server responded with a status of 405 ()"] };
// The planted bug's own effect: the filter hides the card it should keep.
const mutated: Page = { ...clean, steps: [clean.steps[0], { step: "click 0 button#.chip", dom: "<p hidden>no events</p>" }] };

function runDiff(b: Page, again: Page | null) {
  const scratch = mkdtempSync(join(tmpdir(), "minify-diff-again-"));
  try {
    const records: [string, Page | null][] = [
      ["A1", clean],
      ["A2", clean],
      ["A3", clean],
      ["B1", b],
      ["B2", again],
    ];
    for (const [dir, page] of records) {
      if (page === null) continue;
      mkdirSync(join(scratch, dir));
      writeFileSync(join(scratch, dir, "%2Fserendipity.json"), JSON.stringify(page));
    }
    const dirs = ["A1", "B1", "A2", "A3"].map((d) => join(scratch, d));
    const argv = ["tools/check-minify-diff.ts", "diff", ...dirs, ...(again ? ["--again", join(scratch, "B2")] : [])];
    return spawnSync(process.execPath, argv, { encoding: "utf8" });
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

test("without a repeat, one stray reading in b reads as a difference", () => {
  const r = runDiff(strayStep, null);
  assert.equal(r.status, 1, r.stderr);
  assert.ok(r.stdout.includes("diff: 1 of 1 pages differ"), r.stdout);
});

test("a stray step in b alone is left out when b's repeat lacks it", () => {
  const r = runDiff(strayStep, clean);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.ok(r.stdout.includes("diff: 0 of 1 pages differ"), r.stdout);
});

test("a stray step label in b alone is left out when b's repeat lacks it", () => {
  const r = runDiff(strayLabel, clean);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.ok(r.stdout.includes("diff: 0 of 1 pages differ"), r.stdout);
});

test("a stray token in b alone is masked when b's repeat lacks it", () => {
  const r = runDiff(strayToken, clean);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.ok(r.stdout.includes("diff: 0 of 1 pages differ; 5 readings compared (1 tokens masked)"), r.stdout);
});

test("a stray console line in b alone is left out when b's repeat lacks it", () => {
  const r = runDiff(strayConsole, clean);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.ok(r.stdout.includes("diff: 0 of 1 pages differ"), r.stdout);
});

test("a difference both records of b carry still counts", () => {
  const r = runDiff(mutated, mutated);
  assert.equal(r.status, 1, r.stderr);
  assert.ok(
    r.stdout.includes('step 1 (click 0 button#.chip / click 0 button#.chip): DOM differs at token 0 of 3/3: "<p>no events" vs "<p hidden>no events"'),
    r.stdout,
  );
});
