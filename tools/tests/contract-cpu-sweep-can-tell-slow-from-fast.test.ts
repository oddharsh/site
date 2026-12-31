// ── cpu-sweep can tell a slow route from a fast one ─────────────────────────
// tools/cpu-sweep.ts reports CPU per request on a cold isolate, route by route.
// A sweep that read every route as fast would report a clean site forever, so
// this runs it against a fixture Worker whose /spin burns 12 ms of CPU: report
// mode lists it as over 8 ms and still exits 0, --gate fails on it, and the
// allowlist and this CPU model's factor in the budget file each change that
// verdict. With no factor for the CPU model, --gate judges nothing, and on a
// runner whose routes read off its model it judges nothing either. A ceiling
// re-fitted from CI runs has to clear the highest of them (gotcha 81).
//
// Every verdict about a budget is a --replay of the shared live sweep.
// Ten live sweeps took this file to 43 s of CI's 44 s contract suite
// (2026-10-19), because each spawns a node process per sample; the verdicts
// below need the readings, not fresh ones. The first test proves a replay
// reaches the verdict a live run does.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { cpus, tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const ROOT = new URL("../../", import.meta.url);
// relative to the repo root, the sweep's cwd: a relative --bundle has to name a file
const BUNDLE = "tools/fixtures/cpu-sweep/worker.mjs";
// node, whatever runs this test: the sweep times V8, workerd's engine
const node = process.versions.bun ? "node" : process.execPath;
const MODEL = cpus()[0]?.model.trim() ?? "unknown";
const UNCALIBRATED = { machines: {}, routes: {} };
const atFactor = (factor, routes: Record<string, any> = {}) => ({ machines: { [MODEL]: { factor, runs: 1 } }, routes });

// A live sweep takes `routes`; a replay passes `{ replay: report }` and takes no samples.
function sweep(routes, budget, ...flags: any[]) {
  return sweepIn({}, routes, budget, ...flags);
}
function sweepIn(env, routes, budget, ...flags: any[]) {
  const dir = mkdtempSync(join(tmpdir(), "cpu-sweep-"));
  try {
    const out = join(dir, "sweep.json"),
      file = join(dir, "budget.json"),
      recorded = join(dir, "recorded.json");
    writeFileSync(file, JSON.stringify(budget));
    if (typeof routes !== "string") writeFileSync(recorded, JSON.stringify(routes.replay));
    const what = typeof routes === "string" ? ["--routes", routes] : ["--replay", recorded];
    const run = spawnSync(node, ["tools/cpu-sweep.ts", "--bundle", BUNDLE, ...what, "--budget", file, "--out", out, ...flags], {
      cwd: ROOT,
      encoding: "utf8",
      timeout: 110_000,
      env: { ...process.env, GITHUB_ACTIONS: "", GITHUB_STEP_SUMMARY: "", ...env },
    });
    return { code: run.status, stdout: run.stdout, stderr: run.stderr, report: run.status === 2 ? null : JSON.parse(readFileSync(out, "utf8")) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
const row = (report, route) => report.rows.find((r) => r.route === route);

// The one live sweep the budget verdicts share, at this model's factor of 1 with
// no allowlist, so /spin is re-sampled and the rest are not.
let live;
const recording = () => (live ??= sweep("/spin,/still,/copy", atFactor(1)));
// Budget-verdict replays pin the control samples to a quiet floor so parallel
// test workers contending on CI's 4 cores can't push the recorded /robots.txt
// IQR over FLOOR_MAX_MS and flip unrelated --gate tests to inconclusive. The
// verbatim replay test below still replays recording().report untouched, and
// the noisy-runner test exercises the high-IQR branch explicitly.
const withControl = (samples: number[]) => {
  const report = recording().report;
  return { ...report, control: { ...report.control, samples } };
};
const quiet = () => withControl(Array.from({ length: recording().report.control.samples.length }, () => recording().report.control.median));
const replay = (budget, ...flags) => sweep({ replay: quiet() }, budget, ...flags);
const replayIn = (env, budget, ...flags) => sweepIn(env, { replay: quiet() }, budget, ...flags);

test("a 12 ms route reads over the gate, and report mode still passes", () => {
  const { code, report } = recording();
  assert.equal(code, 0, "without --gate nothing fails");
  const spin = row(report, "/spin"),
    still = row(report, "/still");
  assert.ok(spin.ms > report.gateMs, `/spin read ${spin.ms} ms`);
  assert.ok(spin.samples > 1, "a route near its ceiling is sampled again before it's judged");
  assert.equal(still.samples, 1, "a route far under its ceiling isn't");
  assert.ok(still.ms < 4, `/still read ${still.ms} ms`);
});

// A replay that judged its own readings differently from the live run, or took
// fewer re-samples than this budget asks for, would make every test after this
// one prove the replay rather than the gate.
test("a replay against the run's own budget reproduces its report, and refuses a budget that wants samples it never took", () => {
  const raw = recording().report;
  const again = sweep({ replay: raw }, atFactor(1));
  assert.equal(again.code, 0);
  assert.deepEqual(again.report, raw);
  const short = sweep({ replay: raw }, atFactor(1, { "/still": { ceilingMs: 0.01, why: "a ceiling /still is near" } }));
  assert.equal(short.code, 2, "/still was screened once, and this ceiling would re-sample it");
  assert.match(short.stderr, /re-samples \/still, which .* took once/);
});

test("--gate fails on the slow route with an annotation, and passes once the allowlist gives it a ceiling", () => {
  const failed = replayIn({ GITHUB_ACTIONS: "true" }, atFactor(1), "--gate");
  assert.equal(failed.code, 1);
  assert.match(failed.stdout, /^::error title=CPU per route::\/spin read [\d.]+ ms, over the 8 ms gate$/m, "on CI the failure is an annotation");
  const allowed = replay(atFactor(1, { "/spin": { ceilingMs: 1000, why: "the fixture's spin" } }), "--gate");
  assert.equal(allowed.code, 0);
  assert.equal(row(allowed.report, "/spin").ceilingMs, 1000);
});

test("this CPU model's factor scales every reading, and an unknown allowlist entry still fails", () => {
  // A factor of a hundredth: a model 100x faster, so /spin's 12 ms here is about
  // 0.12 reference ms, and only the stray entry fails.
  const { code, report } = replay(atFactor(0.01, { "/nope": { ceilingMs: 20, why: "a route that doesn't exist" } }), "--gate");
  assert.equal(report.calibration.calibrated, true);
  const spin = row(report, "/spin");
  assert.ok(Math.abs(spin.ms - spin.rawMs * 0.01) < 1e-9, "the reported reading is the raw one, scaled");
  assert.ok(spin.ms < report.gateMs, `/spin read ${spin.ms} reference ms`);
  assert.deepEqual(report.unknown, ["/nope"]);
  assert.equal(code, 1, "an entry for a route the sweep doesn't know fails the gate");
});

// /coffee/slots.html answered 503 in the sweep from #1939 to 2026-12-26, because
// the Durable Object stub couldn't speak for the coffee ledger, and the cheap
// error page earned a note to drop its entry. /still reads under the stale line,
// so at 200 it is stale and at 503 it is broken.
test("--gate fails on a budgeted route that answers 5xx, and doesn't call its entry stale", () => {
  const budget = atFactor(1, { "/still": { ceilingMs: 100, why: "the fixture's still" }, "/spin": { ceilingMs: 1000, why: "the fixture's spin" } });
  const answering = (status: number) => {
    const report = quiet();
    const rows = report.rows.map((r) => (r.route === "/still" ? { ...r, status } : r));
    return sweepIn({ GITHUB_ACTIONS: "true" }, { replay: { ...report, rows } }, budget, "--gate");
  };
  const ok = answering(200);
  assert.equal(ok.code, 0);
  assert.deepEqual([ok.report.stale, ok.report.broken], [["/still"], []]);
  const failed = answering(503);
  assert.equal(failed.code, 1);
  assert.deepEqual([failed.report.stale, failed.report.broken], [[], ["/still"]]);
  assert.match(failed.stdout, /^::error title=CPU per route::\/still answered 503, so this timed its error page: /m);
});

test("--gate judges nothing on a CPU model with no factor, and says so", () => {
  const { code, stdout, report } = replayIn({ GITHUB_ACTIONS: "true" }, UNCALIBRATED, "--gate");
  assert.equal(report.calibration.calibrated, false);
  assert.ok(row(report, "/spin").ms > report.gateMs, "the raw reading is still over 8 ms");
  assert.equal(code, 0, "a reading in an unknown model's milliseconds can't fail the gate");
  assert.match(stdout, /^::warning title=CPU per route::--gate judged nothing: config\/cpu-budget\.json has no factor for /m);
});

test("--gate judges nothing on a noisy runner whose control spread exceeds the floor, and says so", () => {
  // IQR over FLOOR_MAX_MS (1 ms): 9 samples with Q3 - Q1 = 2.5 - 0.5 = 2.0 ms.
  const noisy = sweepIn({ GITHUB_ACTIONS: "true" }, { replay: withControl([0.5, 0.5, 0.5, 1.0, 1.5, 2.0, 2.5, 3.0, 3.5]) }, atFactor(1), "--gate");
  assert.equal(noisy.report.inconclusive, true);
  assert.ok(noisy.report.control.iqr > 1, `control IQR read ${noisy.report.control.iqr} ms`);
  assert.ok(row(noisy.report, "/spin").ms > noisy.report.gateMs, "the slow reading is still over 8 ms");
  assert.equal(noisy.code, 0, "a noisy runner can't fail the gate");
  assert.match(
    noisy.stdout,
    /^::warning title=CPU per route::--gate judged nothing, because the run was inconclusive: the control's spread was [\d.]+ ms \(over 1\)$/m,
  );
});

// A factor fits a model's usual runner. One runner, slow all over, failed six
// routes on a PR that changed no Worker byte (#1273, gotcha 57), and the routes
// themselves show it: their median ratio to their usual readings. References of
// 0.01 ms make this machine that runner. A band too wide to cross is the
// control: the same run is judged again.
const everyRoute = (ms: (route: string, recorded: number) => number) => Object.fromEntries(recording().report.rows.map((r) => [r.route, ms(r.route, r.ms)]));
test("--gate judges nothing on a runner whose routes read off their model, and judges once the band allows it", () => {
  const routes = everyRoute(() => 0.01);
  const off = replayIn({ GITHUB_ACTIONS: "true" }, { ...atFactor(1), reference: { drift: 0.15, routes } }, "--gate");
  assert.ok(off.report.reference.drift > 0.15, `drift read ${off.report.reference.drift}`);
  assert.equal(off.report.reference.routes, off.report.rows.length, "every swept route has a reference here");
  assert.equal(off.report.inconclusive, true);
  assert.ok(row(off.report, "/spin").ms > off.report.gateMs, "the reading is still over 8 ms");
  assert.equal(off.code, 0, "a runner off its model can't fail the gate");
  assert.match(
    off.stdout,
    /^::warning title=CPU per route::--gate judged nothing, because the run was inconclusive: its \d+ reference routes read a median \+\d+% off their usual EPYC 7763 ms \(over ±15%\)/m,
  );
  const within = replay({ ...atFactor(1), reference: { drift: 1e9, routes } }, "--gate");
  assert.equal(within.report.inconclusive, false);
  assert.equal(within.code, 1, "inside the band, the slow route fails");
});

// The statistic is a median so that the route a PR slows can't excuse itself:
// /spin reads 1000x its reference here, the others read theirs exactly,
// and /spin still fails.
test("one route far over its reference can't make the run inconclusive", () => {
  const routes = everyRoute((route, ms) => (route === "/spin" ? ms / 1000 : ms));
  const { code, report } = replay({ ...atFactor(1), reference: { drift: 0.15, routes } }, "--gate");
  assert.equal(report.reference.drift, 0);
  assert.equal(report.inconclusive, false);
  assert.equal(code, 1, "/spin fails on its own");
});

test("the committed budget names enough reference routes that one can't move their median", () => {
  const { reference } = JSON.parse(readFileSync(new URL("config/cpu-budget.json", ROOT), "utf8"));
  assert.ok(Object.keys(reference?.routes ?? {}).length >= 10, "config/cpu-budget.json needs 10 or more reference.routes");
  for (const [route, ms] of Object.entries<any>(reference.routes)) assert.ok(ms > 0, `${route}: reference ${ms}`);
  assert.ok(reference.drift > 0 && reference.drift < 1, `reference.drift is ${reference?.drift}`);
});

// A ceiling inside its route's own spread fails PRs that changed no Worker
// byte: after #1386 the 404 read up to 11.30 ms against a ceiling of 10, and 16
// of 54 runs failed (gotcha 81). A row re-fit from CI runs records them in
// `measured`, and its ceiling stays 20% over the highest, rounded up to the
// half millisecond, which is the rule every other ceiling was set by.
test("a re-fitted ceiling stays 20% over the highest CI run it was fit on", () => {
  const { routes } = JSON.parse(readFileSync(new URL("config/cpu-budget.json", ROOT), "utf8"));
  assert.ok(routes["/this-page-does-not-exist"]?.measured, "the 404's row lost the runs its ceiling was fit on");
  for (const [route, { ceilingMs, measured }] of Object.entries<any>(routes)) {
    if (!measured) continue;
    assert.match(measured.on, /^\d{4}-\d{2}-\d{2}$/, `${route}: measured.on`);
    assert.ok(measured.runs >= 30, `${route}: fit on ${measured.runs} runs, and a route spreads about 11% between runs`);
    assert.ok(measured.p50Ms <= measured.p99Ms && measured.p99Ms <= measured.highestMs, `${route}: measured is ${JSON.stringify(measured)}`);
    const needs = Math.ceil(measured.highestMs * 1.2 * 2) / 2;
    assert.ok(ceilingMs >= needs, `${route}: a ${ceilingMs} ms ceiling is inside 20% of its highest run, ${measured.highestMs} ms; it needs ${needs}`);
  }
});

// The warm-up has to be what makes /icu cheap, so --cold-icu, which skips it,
// must read it heavy again. A ratio, since a runner slow all over moves both
// readings: a 2 ms limit on the warm one failed at 2.394 ms, a 5-sample median, on
// a PR that changed no Worker byte (#2515, 2026-12-31). On an M3 Max cold read
// 11.6 to 15.7 ms and warm 0.32 to 1.09, never under 11x apart, half of the 30
// pairs beside 32 busy processes; without the warm-up the two are the same
// reading. The tight ceiling confirms a noisy sample with a median (#2483).
test("a route's first date format is cheap in a warm process, and --cold-icu shows the cold one", () => {
  const budget = atFactor(1, { "/icu": { ceilingMs: 2, why: "confirm a near miss" } });
  const warm = row(sweep("/icu", budget).report, "/icu"),
    cold = row(sweep("/icu", budget, "--cold-icu").report, "/icu");
  assert.ok(cold.ms > 2 * warm.ms, `/icu read ${cold.ms} ms cold and ${warm.ms} ms warmed, so the warm-up proves nothing`);
});

// node loads crypto.subtle per isolate on first use, which workerd never pays,
// and after #1746 put a SHA-256 on every POST body, MCP routes read 4 to 6 ms
// over their old cost on every CI model. The warm-up has to be what makes /digest
// cheap, so --cold-platform must read it heavy again (gotcha 107), and /spin, timed in the same
// warmed run, still reads over the gate. A ratio, since CI reads about 2.5x a
// laptop's raw ms: on an M3 Max cold read 2.27 to 3.91 ms and warm 0.29 to 0.67
// (2026-11-20), and without the warm-up the two are the same reading.
// Give both sweeps a tight ceiling so a single noisy sample between 1.5 and 6 ms
// is confirmed with a 5-sample median instead of failing the 2x ratio (same root
// cause as /icu in #2483).
test("a route's first SHA-256 is cheap after the platform warm-up, and --cold-platform shows the cold one", () => {
  const warm = row(sweep("/digest", atFactor(1, { "/digest": { ceilingMs: 2, why: "platform is already warm" } })).report, "/digest"),
    cold = row(sweep("/digest", atFactor(1, { "/digest": { ceilingMs: 2, why: "confirm cold platform cost" } }), "--cold-platform").report, "/digest");
  assert.ok(cold.ms > 2 * warm.ms, `/digest read ${cold.ms} ms cold and ${warm.ms} ms warmed, so the warm-up proves nothing`);
  assert.ok(row(recording().report, "/spin").ms > recording().report.gateMs, "the warm-up hid a slow route");
});

// A route measured without its bindings measures a crash: cal copies env, and a
// binding that lived only behind the env proxy was gone from the copy, so
// /coffee/slots.html threw on BOOKINGS. Every declared binding is an own property.
test("a declared binding survives a copy of env", () => {
  assert.equal(row(recording().report, "/copy").status, 200, "/copy lost BOOKINGS or HOST_TIMEZONE");
});
