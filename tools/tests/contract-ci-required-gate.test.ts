import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { ROOT, assert, test } from "./contract-shared.ts";

// Parse the real workflow with Bun's YAML parser under both test runners.
// CI is ONE job since 2026-09-28, so the join job and its failure predicate
// are gone: a single job named `validate` fails the required check by itself.
const workflow = JSON.parse(
  execFileSync(
    "bun",
    [
      "-e",
      "console.log(JSON.stringify(Bun.YAML.parse(require('node:fs').readFileSync(process.argv[1], 'utf8'))))",
      fileURLToPath(new URL(".github/workflows/ci.yml", ROOT)),
    ],
    { encoding: "utf8" },
  ),
);

// The suite step: `bun run test`, narrowed on a pull request to the files its
// diff can reach (tools/test-inputs.ts) plus 1 in 5 of the rest, and whole
// everywhere else.
const SUITE = "bun tools/test-inputs.ts run --map test-inputs.json --sample 5";

// lens-reader has its own install, so no root step typechecks or tests it.
const READER = "bun install --frozen-lockfile && bun run typecheck && bun run test";

test("only a pull request restores the map that narrows the suite, so main runs all of it", () => {
  const { steps } = workflow.jobs.validate;
  const restore = steps.findIndex((step) => String(step.uses ?? "").startsWith("actions/cache/restore@") && step.with?.path === "test-inputs.json");
  assert.ok(restore >= 0, "validate restores the test input map");
  assert.equal(steps[restore].if, "github.event_name == 'pull_request'", "a push to main must find no map and run the whole suite");
  assert.equal(steps[restore].with["restore-keys"], "test-inputs-");
  assert.ok(restore < steps.findIndex((step) => step.run === SUITE), "the map is in place before the suite reads it");
});

test("CI is one required job named validate that cannot be skipped or softened", () => {
  // `attest` (2026-10-01) signs the served manifest on a push to main. It is
  // not a check anybody requires, it needs validate, and it cannot fail the run;
  // contract-production-serves-what-ci-built holds its shape. `cpu-sweep`
  // checks CPU per route: inside validate it pushed the required check from
  // about 55 s to 116 s (route-cpu.ts, since folded into cpu-sweep.ts,
  // 2026-10-08) and to 83-86 s (cpu-sweep.ts, 2026-10-09), so it gets its own runner. From 2026-10-09 it runs with
  // --gate, so a route over its ceiling fails the JOB; continue-on-error keeps
  // the RUN's conclusion success, because promote-production releases only a
  // successful run and a CPU regression must never hold up a release.
  // `controls` (2026-10-29) plants each guard's defect and fails if the guard
  // misses it. A blind guard is a finding about the checks, not about the
  // commit, so it reports on the same terms as the CPU job.
  // `browser-check` (2026-11-10) opens every page in Chrome and reads sideways
  // scroll, layout shift, early Intl and uncaught errors (gotchas 92, 97, 98).
  // A page that fails one is a bug to fix, and it reports on the same terms.
  // `act-check` (2026-11-20) operates every control on every page once and
  // reads what each press caused (gotcha 108). A dead button is a bug to fix
  // too, and it reports the same way.
  // `routes-remote` (2026-12-05) probes the route oracle's remote rows on the
  // pull request's preview URL. Production content moving under a row is a
  // finding, so it reports the same way too.
  assert.deepEqual(Object.keys(workflow.jobs), ["validate", "cpu-sweep", "controls", "browser-check", "act-check", "routes-remote", "attest"]);
  for (const name of ["cpu-sweep", "controls", "browser-check", "act-check", "routes-remote"]) {
    const job = workflow.jobs[name];
    assert.equal(job["continue-on-error"], true, `${name} may fail its job, never the run promote-production waits on`);
    assert.equal(job.needs, undefined, `nothing waits on ${name}, and it waits on nothing`);
    assert.ok(
      !Object.values<{ needs?: string | string[]; steps: { uses?: string; with?: Record<string, string> }[] }>(workflow.jobs).some((other) =>
        [other.needs].flat().includes(name),
      ),
      `no job may need ${name}`,
    );
  }
  const report = workflow.jobs["cpu-sweep"];
  assert.ok(
    report.steps.some((step) => /cpu-sweep-workerd\.ts --gate/.test(step.run ?? "")),
    "the CPU job gates on bare workerd",
  );
  assert.ok(!report.steps.some((step) => String(step.uses ?? "").startsWith("actions/setup-node@")), "the workerd CPU job needs no Node setup");
  assert.ok(!workflow.jobs.validate.steps.some((step) => /cpu-sweep/.test(step.run ?? "")), "the sweep stays out of validate, which it slows");
  const { validate } = workflow.jobs;
  // The `main` ruleset requires a check with exactly this name.
  assert.equal(validate.name, "validate");
  // A skipped required job reads as passing on GitHub, so nothing may skip it.
  assert.equal(validate.if, undefined);
  assert.equal(validate["continue-on-error"], undefined);
  for (const step of validate.steps) {
    assert.equal(step["continue-on-error"], undefined, `${step.name} must be able to fail the job`);
  }
});

test("a dictionary roll skips the four advisory jobs only while validate holds it to src/dict", () => {
  const TITLE = "chore(dcz): roll the dictionaries onto what production serves";
  const BRANCH = "chore/dictionary-roll";
  const roll = readFileSync(new URL(".github/workflows/dictionary-roll.yml", ROOT), "utf8");
  assert.ok(roll.includes(`BRANCH: ${BRANCH}\n`), "the workflow that opens the roll still uses this branch");
  assert.ok(roll.includes(`git commit -m "${TITLE}\n`), "and this commit title");
  assert.ok(roll.includes(`--title "${TITLE}"`), "and this PR title, which the squash merge keeps");

  const skip = `github.head_ref != '${BRANCH}' && !startsWith(github.event.head_commit.message, '${TITLE}')`;
  for (const name of ["cpu-sweep", "controls", "browser-check", "act-check"]) assert.equal(workflow.jobs[name].if, skip, name);
  const { steps } = workflow.jobs.validate;
  const hold = steps.findIndex((step) => step.name === "Hold a dictionary roll to src/dict");
  assert.equal(steps[hold].if, `github.head_ref == '${BRANCH}' || startsWith(github.event.head_commit.message, '${TITLE}')`);
  assert.equal(steps[hold - 1].with["fetch-depth"], 2, "the step reads HEAD^1");

  const dir = mkdtempSync(join(tmpdir(), "dictionary-roll-"));
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], { cwd: dir });
  const commit = (file: string) => {
    mkdirSync(join(dir, file, ".."), { recursive: true });
    writeFileSync(join(dir, file), file);
    git("add", "-A");
    git("commit", "-q", "-m", file);
  };
  const held = () => spawnSync("bash", ["-c", steps[hold].run], { cwd: dir, encoding: "utf8" });
  try {
    git("init", "-q");
    commit("README.md");
    commit("src/dict/a-dict/one.js");
    assert.equal(held().status, 0, held().stderr);
    commit("src/dictation.ts");
    assert.equal(held().status, 1);
    assert.match(held().stdout, /Outside src\/dict: src\/dictation\.ts$/m);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("validate still runs the checks that protect what ships", () => {
  const runs = workflow.jobs.validate.steps.map((step) => step.run ?? "").join("\n");
  // pages:check is here because #1001 dropped it from validate and nothing
  // noticed for 16 days (gotcha 32).
  for (const command of [
    "bun run lint",
    "bun run typecheck",
    "bun run perf-budget",
    "bun run derive:check",
    "bun run pages:check",
    "bun run routes:check",
    SUITE,
    "bun run --filter cal-aadhar-sh test",
  ]) {
    assert.ok(runs.includes(command), `validate no longer runs ${command}`);
  }
});

test("manual CI keeps checkout and cache scope on the dispatched revision", () => {
  assert.ok(Object.hasOwn(workflow.on, "workflow_dispatch"));
  assert.equal(workflow.on.workflow_dispatch?.inputs, undefined);
  const checkouts = Object.values<{ needs?: string | string[]; steps: { uses?: string; with?: Record<string, string> }[] }>(workflow.jobs)
    .flatMap((job) => job.steps)
    .filter((step) => step.uses?.startsWith("actions/checkout@"));
  assert.ok(checkouts.length > 0);
  for (const checkout of checkouts) {
    assert.equal(checkout.with?.ref, undefined, "checkout must use the event's revision and cache scope");
    assert.equal(checkout.with?.repository, undefined, "checkout must use the event's repository");
  }
});

// Steps run in the background since 2026-10-06 (gotcha 54). Concurrency is
// only safe along three edges, and breaking any of them weakens the gate
// without turning it red, so each is asserted here instead of trusted.
test("background steps keep the three ordering edges and all join before the job ends", () => {
  const { steps } = workflow.jobs.validate;
  const at = (run) => {
    const i = steps.findIndex((step) => step.run === run);
    assert.ok(i >= 0, `validate no longer runs \`${run}\` as its own step`);
    return i;
  };
  const waited = (id, before) => steps.slice(0, before).some((step) => step.wait === id || (Array.isArray(step.wait) && step.wait.includes(id)));

  // A background step needs an id for anything to wait on or cancel it.
  for (const step of steps.filter((s) => s.background)) assert.ok(step.id, `${step.name} runs in the background without an id`);

  // The suite reads .build/, and two of its tests skip without one. The build
  // may run in the background, but every step that reads .build/ starts after
  // it has finished.
  const build = at("bun run perf-budget");
  const built = (i) => i > build && (!steps[build].background || waited(steps[build].id, i));
  const cut = steps.findIndex((step) => String(step.run ?? "").startsWith("bun run served:manifest"));
  assert.ok(cut >= 0 && built(cut), "the manifest is cut from a finished build");
  assert.ok(built(at(SUITE)), "the suite must start after the build it reads");
  assert.ok(built(at("bun run routes:check --prebuilt .cloudflare/output/v1/workers/default/bundle")), "the route oracle loads the build's bundle");

  // lint and both typechecks open with the generator; it finishes, once, first.
  const gen = at("bun tools/gen-runtime-types.ts");
  for (const run of ["bun run lint", "bun run typecheck", READER]) {
    const i = at(run);
    assert.ok(gen < i && (!steps[gen].background || waited(steps[gen].id, i)), `generate the runtime types before \`${run}\` races to`);
  }

  // The suite needs timbrado's engine finished, not merely started.
  const engine = steps.find((step) => String(step.run ?? "").includes("ensureTimbradoEngine"));
  assert.ok(engine?.id, "the engine build needs an id to wait on");
  assert.ok(!engine.background || waited(engine.id, at(SUITE)), "the suite must wait for timbrado's engine");

  // Nothing ends the job unjoined: the last step waits for every background one.
  assert.ok(Object.hasOwn(steps.at(-1), "wait-all"), "validate must end with a wait-all, so a failed background check fails by name");
});

test("PR validate skips Node setup and runs perf-budget's dry-run under bun", () => {
  const { steps } = workflow.jobs.validate;
  const setupNode = steps.find((step) => step.name === "Set up Node.js");
  const build = steps.find((step) => step.run === "bun run perf-budget");
  assert.equal(setupNode?.if, "github.event_name != 'pull_request'");
  assert.ok(!setupNode.background, "conditional Node setup must finish before the build");
  assert.ok(steps.indexOf(setupNode) < steps.indexOf(build));
  assert.ok(!steps.some((step) => step.wait === "node"));
  assert.equal(build?.env?.PERF_BUDGET_BUN_ONLY, "${{ github.event_name == 'pull_request' && '1' || '' }}");
});
