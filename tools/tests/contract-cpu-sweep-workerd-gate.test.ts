// ── workerd CPU sweep gates calibrated runs and catches regressions ──────────
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ROOT, assert, test } from "./contract-shared.ts";
import { DEFAULT_ROUTES, GATE_MS, judgeWorkerdSweep } from "../lib/cpu-sweep-workerd-gate.ts";
import type { WorkerdBudget, WorkerdReport } from "../lib/cpu-sweep-workerd-gate.ts";

const BUN = process.versions.bun ? process.execPath : "bun";

const EPYC = "AMD EPYC 7763 64-Core Processor";

function makeReport(overrides: Partial<WorkerdReport> = {}): WorkerdReport {
  return {
    runtime: "workerd",
    machine: EPYC,
    control: { route: "/robots.txt", medianCpuMs: 0.14, iqrMs: 0.02, samples: [0.13, 0.14, 0.14, 0.15, 0.16] },
    routes: [
      { route: "/finger", status: 200, medianCpuMs: 9.0, medianWallMs: 8.5, samples: [8.8, 9.0, 9.2], bytes: 1432 },
      { route: "/encode", status: 200, medianCpuMs: 6.1, medianWallMs: 5.5, samples: [6.0, 6.1, 6.2], bytes: 1131 },
      { route: "/", status: 200, medianCpuMs: 6.8, medianWallMs: 6.1, samples: [6.7, 6.8, 6.9], bytes: 38219 },
    ],
    ...overrides,
  };
}

function makeBudget(overrides: Partial<WorkerdBudget> = {}): WorkerdBudget {
  return {
    machines: { [EPYC]: { factor: 1, runs: 29 } },
    reference: { drift: 0.15, routes: { "/finger": 9.0, "/encode": 6.1, "/": 6.8 } },
    routes: {
      "/finger": { ceilingMs: 16, why: "finger" },
      "/encode": { ceilingMs: 9, why: "encode" },
      "/": { ceilingMs: 10.5, why: "home" },
    },
    ...overrides,
  };
}

test("judgeWorkerdSweep scales by CPU model, enforces ceilings, and flags 5xx and unknown entries", () => {
  const clean = judgeWorkerdSweep(makeReport(), makeBudget());
  assert.equal(clean.judged, true);
  assert.equal(clean.failed, false);
  assert.deepEqual(clean.over, []);

  // A route exceeding its ceiling fails the gate.
  const slow = judgeWorkerdSweep(
    makeReport({
      routes: [
        { route: "/finger", status: 200, medianCpuMs: 20.0, medianWallMs: 19.0, samples: [19.8, 20.0, 20.2], bytes: 1432 },
        { route: "/encode", status: 200, medianCpuMs: 6.1, medianWallMs: 5.5, samples: [6.0, 6.1, 6.2], bytes: 1131 },
        { route: "/", status: 200, medianCpuMs: 6.8, medianWallMs: 6.1, samples: [6.7, 6.8, 6.9], bytes: 38219 },
      ],
    }),
    makeBudget(),
  );
  assert.equal(slow.judged, true);
  assert.equal(slow.failed, true);
  assert.deepEqual(
    slow.over.map((r) => r.route),
    ["/finger"],
  );

  // Machine factor scales raw ms before judging.
  const scaled = judgeWorkerdSweep(makeReport(), makeBudget({ machines: { [EPYC]: { factor: 2.0, runs: 29 } }, reference: undefined }));
  assert.equal(scaled.failed, true);
  assert.equal(scaled.rows.find((r) => r.route === "/finger")?.ms, 18);

  // An unbudgeted route falls back to GATE_MS (8 ms).
  const unbudgeted = judgeWorkerdSweep(
    makeReport({
      routes: [{ route: "/custom-slow", status: 200, medianCpuMs: GATE_MS + 1, medianWallMs: 9, samples: [9, 9, 9], bytes: 10 }],
    }),
    makeBudget({ routes: {}, reference: undefined }),
  );
  assert.equal(unbudgeted.failed, true);
  assert.equal(unbudgeted.over[0].ceilingMs, GATE_MS);

  // A 5xx on a budgeted route fails as broken rather than passing as stale.
  const broken = judgeWorkerdSweep(
    makeReport({
      routes: [
        { route: "/finger", status: 503, medianCpuMs: 1.0, medianWallMs: 1.0, samples: [1.0, 1.0, 1.0], bytes: 10 },
        { route: "/encode", status: 200, medianCpuMs: 6.1, medianWallMs: 5.5, samples: [6.0, 6.1, 6.2], bytes: 1131 },
        { route: "/", status: 200, medianCpuMs: 6.8, medianWallMs: 6.1, samples: [6.7, 6.8, 6.9], bytes: 38219 },
      ],
    }),
    makeBudget(),
  );
  assert.equal(broken.failed, true);
  assert.deepEqual(
    broken.broken.map((r) => r.route),
    ["/finger"],
  );
  assert.deepEqual(broken.stale, []);

  // An unknown budget entry always fails.
  const unknown = judgeWorkerdSweep(makeReport(), makeBudget({ routes: { ...makeBudget().routes, "/ghost": { ceilingMs: 20, why: "gone" } } }));
  assert.equal(unknown.failed, true);
  assert.deepEqual(unknown.unknown, ["/ghost"]);
});

test("judgeWorkerdSweep treats uncalibrated models, noisy controls, and off-model drift as inconclusive", () => {
  const uncalibrated = judgeWorkerdSweep(makeReport({ machine: "Unknown Future CPU" }), makeBudget());
  assert.equal(uncalibrated.calibration.calibrated, false);
  assert.equal(uncalibrated.judged, false);
  assert.equal(uncalibrated.failed, false);

  const noisy = judgeWorkerdSweep(
    makeReport({ control: { route: "/robots.txt", medianCpuMs: 1.5, iqrMs: 2.0, samples: [0.2, 0.5, 1.5, 3.0, 4.0] } }),
    makeBudget(),
  );
  assert.equal(noisy.noisy, true);
  assert.equal(noisy.inconclusive, true);
  assert.equal(noisy.failed, false);

  const drifted = judgeWorkerdSweep(makeReport(), makeBudget({ reference: { drift: 0.15, routes: { "/finger": 4.0, "/encode": 3.0, "/": 3.0 } } }));
  assert.equal(drifted.offModel, true);
  assert.equal(drifted.inconclusive, true);
  assert.equal(drifted.failed, false);
});

test("the committed config/cpu-budget-workerd.json satisfies the reference-route and gotcha-81 ceiling rules", () => {
  const budget = JSON.parse(readFileSync(new URL("config/cpu-budget-workerd.json", ROOT), "utf8"));
  assert.ok(Object.keys(budget.machines).length >= 5, "workerd budget must calibrate the CI CPU models");
  assert.equal(budget.machines[EPYC]?.factor, 1, "EPYC 7763 is the reference model");
  assert.ok(Object.keys(budget.reference?.routes ?? {}).length >= 10, "workerd budget needs >=10 reference routes");
  assert.ok(budget.reference.drift > 0 && budget.reference.drift < 1);

  const known = new Set(DEFAULT_ROUTES);
  for (const [route, entry] of Object.entries<any>(budget.routes)) {
    assert.ok(known.has(route), `${route} is not in DEFAULT_ROUTES`);
    assert.ok(entry.measured, `${route} must carry measured fit stats`);
    assert.match(entry.measured.on, /^\d{4}-\d{2}-\d{2}$/);
    assert.ok(entry.measured.runs >= 30, `${route}: fit on ${entry.measured.runs} runs`);
    assert.ok(entry.measured.p50Ms <= entry.measured.p99Ms && entry.measured.p99Ms <= entry.measured.highestMs);
    const needs = Math.ceil(entry.measured.highestMs * 1.2 * 2) / 2;
    assert.ok(entry.ceilingMs >= needs, `${route}: ceiling ${entry.ceilingMs} < required ${needs}`);
  }
});

test("CLI --replay --gate emits CI annotations on failure and exits 0 when within budget", () => {
  const dir = mkdtempSync(join(tmpdir(), "csw-replay-"));
  try {
    const recPath = join(dir, "rec.json");
    const budgetPath = join(dir, "budget.json");
    const outPath = join(dir, "out.json");
    writeFileSync(recPath, JSON.stringify(makeReport()));
    writeFileSync(budgetPath, JSON.stringify(makeBudget()));

    const pass = spawnSync(BUN, ["tools/cpu-sweep-workerd.ts", "--replay", recPath, "--budget", budgetPath, "--out", outPath, "--gate", "--markdown"], {
      cwd: ROOT,
      encoding: "utf8",
      env: { ...process.env, GITHUB_ACTIONS: "true", GITHUB_STEP_SUMMARY: "" },
    });
    assert.equal(pass.status, 0, pass.stderr + pass.stdout);
    assert.match(pass.stdout, /### CPU per request, cold isolate \(workerd\)/);

    const tightBudget = makeBudget({ routes: { ...makeBudget().routes, "/finger": { ceilingMs: 5, why: "tight" } } });
    writeFileSync(budgetPath, JSON.stringify(tightBudget));
    const fail = spawnSync(BUN, ["tools/cpu-sweep-workerd.ts", "--replay", recPath, "--budget", budgetPath, "--out", outPath, "--gate"], {
      cwd: ROOT,
      encoding: "utf8",
      env: { ...process.env, GITHUB_ACTIONS: "true", GITHUB_STEP_SUMMARY: "" },
    });
    assert.equal(fail.status, 1);
    assert.match(fail.stdout, /^::error title=CPU per route \(workerd\)::\/finger read 9\.00 ms, over the 5 ms ceiling/m);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
