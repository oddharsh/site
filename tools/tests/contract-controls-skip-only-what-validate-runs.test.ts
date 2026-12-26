// ── controls skip only the baselines validate runs (gotcha 130) ──────────────
// In CI, tools/controls.ts skips the baseline of each check in
// PROVEN_BY_VALIDATE, because validate runs it on the same commit and a red
// validate blocks the merge. That holds only while validate's job still runs
// each listed line, unconditionally, in a step that can fail it. This reads
// .github/workflows/ci.yml and holds the table to it.
//
// On a push it also skips the one-page browser baselines, because browser-check
// and act-check read every page of the same commit. That holds only while each
// job sweeps the whole manifest off a pull request, in the viewport and engine
// the control names.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { CONTROLS, PROVEN_BY_VALIDATE, provenBy, sweptBy } from "../lib/controls.ts";

const read = (path: string) => readFileSync(new URL(`../../${path}`, import.meta.url), "utf8");

/** One job's block of ci.yml. */
function jobText(id: string): string {
  const ci = read(".github/workflows/ci.yml");
  const at = ci.indexOf(`\n  ${id}:\n`);
  assert.ok(at >= 0, `ci.yml has no ${id} job`);
  const job = ci.slice(at);
  const end = job.slice(1).search(/\n  [a-z][\w-]*:\n/);
  return end < 0 ? job : job.slice(0, end + 1);
}

/** validate's steps, each as its `run:` text and whether an `if:` or `continue-on-error:` can keep it from failing the job. */
function validateSteps(): { run: string; gated: boolean }[] {
  return jobText("validate")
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

const swept = CONTROLS.map((c) => sweptBy(c.run)).filter((s) => s !== null);

test("the jobs that stand in for a page's baseline sweep every page off a pull request", () => {
  const PICK = "PICK: ${{ github.event_name == 'pull_request' && '--changed HEAD^1 --sample 5' || '' }}";
  const runs = {
    "browser-check": "run: bun run browser:check -- --viewport ${{ matrix.viewport }} --engine ${{ matrix.engine }} $PICK",
    "act-check": "run: bun run act:check -- $PICK",
  };
  const skips = (id: string) => /\n    if: (.*)/.exec(jobText(id))?.[1];
  for (const [id, run] of Object.entries(runs)) {
    const job = jobText(id);
    assert.ok(job.includes(PICK), `${id} no longer reads every page off a pull request, so it proves no baseline`);
    // A matrix may deal the pages out across runners; together they still read all of them.
    assert.ok(job.replace("--shard ${{ matrix.shard }} ", "").includes(run), `${id} no longer runs \`${run}\``);
    // A dictionary roll skips the sweeps and controls together (#2407).
    assert.equal(skips(id), skips("controls"), `${id} can be skipped while controls still counts on it for baselines`);
  }
});

test("each swept control names a page and a leg its job reads", () => {
  const manifest: { surfaces: { path: string }[] } = JSON.parse(read("config/site-manifest.json"));
  const pages = new Set(manifest.surfaces.map((s) => s.path));
  const legs = jobText("browser-check");
  assert.equal(new Set(swept.map((s) => s.job)).size, 2, "both sweeps stand in for a control's baseline");
  for (const { job, viewport, engine, page } of swept) {
    assert.ok(pages.has(page), `no sweep reads ${page}, which is not in config/site-manifest.json`);
    if (job === "browser-check")
      assert.ok(legs.includes(`- { viewport: ${viewport}, engine: ${engine} }`), `no browser-check leg reads ${viewport} in ${engine}`);
  }
});

test("a swept page's baseline is skipped on a push and runs on a pull request and a workstation", () => {
  const page = ["bun", "tools/check-browser.ts", "--only", "/search", "--viewport", "phone"];
  assert.equal(provenBy(page, { GITHUB_ACTIONS: "true", GITHUB_EVENT_NAME: "push" }), "browser-check");
  assert.equal(provenBy(page, { GITHUB_ACTIONS: "true", GITHUB_EVENT_NAME: "pull_request" }), null);
  assert.equal(provenBy(page, {}), null);
  assert.equal(provenBy(["bun", "run", "typecheck"], { GITHUB_ACTIONS: "true", GITHUB_EVENT_NAME: "pull_request" }), "validate");
  // A flag the sweep doesn't pass, or two pages at once, is a different reading.
  assert.equal(sweptBy([...page, "--base", "https://aadhar.sh"]), null);
  assert.equal(sweptBy(["bun", "tools/check-interactions.ts", "--only", "/lwe/fuse,/search"]), null);
  assert.equal(sweptBy(["bun", "tools/check-minify-diff.ts", "--only", "/search"]), null);
});
