// ── controls skip only the baselines validate runs (gotcha 130) ──────────────
// In CI, tools/controls.ts skips the baseline of each check in
// PROVEN_BY_VALIDATE, because validate runs it on the same commit and a red
// validate blocks the merge. That holds only while validate's job still runs
// each listed line, unconditionally, in a step that can fail it. This reads
// .github/workflows/ci.yml and holds the table to it.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { CONTROLS, PROVEN_BY_VALIDATE } from "../lib/controls.ts";

/** validate's steps, each as its `run:` text and whether an `if:` or `continue-on-error:` can keep it from failing the job. */
function validateSteps(): { run: string; gated: boolean }[] {
  const ci = readFileSync(new URL("../../.github/workflows/ci.yml", import.meta.url), "utf8");
  const job = ci.slice(ci.indexOf("\n  validate:\n"));
  const end = job.slice(1).search(/\n  [a-z][\w-]*:\n/);
  const body = end < 0 ? job : job.slice(0, end + 1);
  return body
    .split(/\n {6}- /)
    .slice(1)
    .map((step) => ({
      run: (step.match(/\n {8}run: (?:\|\n)?([\s\S]*?)(?=\n {8}[a-z-]+:|$)/)?.[1] ?? "").replace(/\n +/g, "\n"),
      gated: /\n {8}(if|continue-on-error):/.test(`\n${step}`),
    }));
}

test("validate runs every line that stands in for a skipped baseline, ungated", () => {
  const steps = validateSteps();
  assert.ok(steps.length > 10, `read ${steps.length} steps from validate; the job's layout moved`);
  for (const [check, lines] of PROVEN_BY_VALIDATE)
    for (const line of lines) {
      const step = steps.find((s) => s.run.split("\n").some((l) => l.trim() === line));
      assert.ok(step, `validate no longer runs \`${line}\`, so the baseline for \`${check}\` is unproven`);
      assert.ok(!step.gated, `validate runs \`${line}\` behind an if: or continue-on-error, so it can't prove \`${check}\``);
    }
});

test("every check PROVEN_BY_VALIDATE names is a check some control runs", () => {
  const checks = new Set(CONTROLS.map((c) => c.run.join(" ")));
  for (const check of PROVEN_BY_VALIDATE.keys()) assert.ok(checks.has(check), `no control runs \`${check}\`; drop it from PROVEN_BY_VALIDATE`);
});

test("a step behind an if: reads as gated", () => {
  const steps = validateSteps();
  assert.ok(
    steps.some((s) => s.gated && s.run.includes("served:manifest")),
    "the push-only served-manifest step read as ungated",
  );
});
