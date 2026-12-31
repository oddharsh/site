// ── controls skip only the baselines validate runs (gotcha 130) ──────────────
// In CI, tools/controls.ts skips the baseline of each check in
// PROVEN_BY_VALIDATE, because validate runs it on the same commit and a red
// validate blocks the merge. That holds only while validate's job still runs
// each listed line, unconditionally, in a step that can fail it. This reads
// .github/workflows/ci.yml and holds the table to it.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { BROWSER_LEGS, CONTROLS, PROVEN_BY_VALIDATE, provenByPageJob } from "../lib/controls.ts";
import { ROOT } from "./contract-shared.ts";

/** validate's steps, each as its `run:` text and whether an `if:` or `continue-on-error:` can keep it from failing the job. */
function validateSteps(): { run: string; gated: boolean }[] {
  const ci = readFileSync(new URL("../../.github/workflows/ci.yml", import.meta.url), "utf8");
  const job = ci.slice(ci.indexOf("\n  validate:\n"));
  const end = job.slice(1).search(/\n {2}[a-z][\w-]*:\n/);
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

test("a page reading is proven by the job that sweeps it, and by nothing when a flag is unknown", () => {
  const by = (line: string) => provenByPageJob(line.split(" "));
  assert.equal(by("bun tools/check-interactions.ts --only /lwe/dac"), "act-check");
  assert.equal(by("bun tools/check-interactions.ts --only /lwe/dac --control go"), "act-check");
  assert.equal(by("bun tools/check-browser.ts --only /access --viewport phone --engine webkit"), "browser-check");
  assert.equal(by("bun tools/check-browser.ts --only /access --viewport desktop"), "browser-check");
  assert.equal(by("bun tools/check-browser.ts --only /access --viewport desktop --engine webkit"), null, "no leg runs desktop WebKit");
  assert.equal(by("bun tools/check-browser.ts --only /access --viewport phone --base https://aadhar.sh"), null);
  assert.equal(by("bun tools/check-interactions.ts --list"), null);
  assert.equal(by("bun tools/check-minify-diff.ts catch serendipity:3 --only /serendipity"), null);
});

test("on a push the page jobs read every page a skipped baseline names, in every leg", () => {
  const ci = readFileSync(new URL(".github/workflows/ci.yml", ROOT), "utf8");
  const jobText = (name: string, next: string) => ci.slice(ci.indexOf(`\n  ${name}:\n`), ci.indexOf(`\n  ${next}:\n`));
  const pick = "\n          PICK: ${{ github.event_name == 'pull_request' && '--changed HEAD^1 --sample 5' || '' }}\n";
  const browser = jobText("browser-check", "act-check");
  assert.ok(browser.includes(`${pick}        run: bun run browser:check -- --viewport \${{ matrix.viewport }} --engine \${{ matrix.engine }} $PICK\n`));
  const legs = [...browser.matchAll(/- \{ viewport: (\w+), engine: (\w+) \}/g)].map((m) => `${m[1]} ${m[2]}`);
  assert.deepEqual(legs, BROWSER_LEGS);
  const act = jobText("act-check", "routes-remote");
  assert.ok(act.includes(`${pick}        run: bun run act:check -- --shard \${{ matrix.shard }} $PICK\n`));
  const shards: string[] = JSON.parse(act.match(/\n {8}shard: (\[.*?\])\n/)?.[1] ?? "[]");
  assert.ok(shards.length > 0, "act-check's shard matrix moved; read it again here");
  assert.deepEqual(
    shards,
    shards.map((_, i) => `${i + 1}/${shards.length}`),
    "the matrix must list each shard 1..n of n once",
  );
  const surfaces: { path: string }[] = JSON.parse(readFileSync(new URL("config/site-manifest.json", ROOT), "utf8")).surfaces;
  const swept = new Set(surfaces.map((s) => s.path));
  const skipped = CONTROLS.filter((c) => provenByPageJob(c.run)).map((c) => c.run[c.run.indexOf("--only") + 1]);
  assert.ok(skipped.length >= 10, `only ${skipped.length} controls read a page the page jobs sweep`);
  for (const page of skipped) assert.ok(swept.has(page), `${page} is no manifest surface, so no page job reads it`);
});

test("a step behind an if: reads as gated", () => {
  const steps = validateSteps();
  assert.ok(
    steps.some((s) => s.gated && s.run.includes("served:manifest")),
    "the push-only served-manifest step read as ungated",
  );
});
