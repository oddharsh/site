// ── CI skips only what serves the same bytes ────────────────────────────────
// Gotcha 147. ci.yml's `served` job lets the others skip, and GitHub reads a
// skipped required job as passed. So this pins which changes, and which types
// in a pull request's title, may skip which jobs, that a gate with no answer skips nothing, and that a skipped push run
// never promotes.
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ROOT, assert, test } from "./contract-shared.ts";
import { PROSE_CONTRACTS, TYPES, plan, runAll } from "../lib/served-gate.ts";

const yaml = (name: string) =>
  JSON.parse(
    execFileSync("bun", ["-e", "console.log(JSON.stringify(Bun.YAML.parse(await Bun.stdin.text())))"], {
      input: readFileSync(new URL(`.github/workflows/${name}`, ROOT)),
      encoding: "utf8",
    }),
  );
const ci = yaml("ci.yml");
const PAGES = ["cpu-sweep", "browser-check", "act-check", "routes-remote"];
const skips = (changed: string[], identical: boolean, title = "", edited = changed) => plan({ changed, edited, identical, title }).skip;

test("a README edit that serves the same bytes skips every job, whatever its title says", () => {
  for (const file of ["README.md", "cal/README.md", "REVIEW.md", "LICENSE"])
    for (const title of ["Update README.md", "docs: x", "feat: x"]) assert.deepEqual(skips([file], true, title), [...PAGES, "validate", "controls"], file);
});

test("the same README edit runs everything when a served byte moved", () => {
  assert.deepEqual(skips(["README.md"], false), []);
});

test("matching bytes never excuse a file some check reads", () => {
  for (const file of ["docs/GOTCHAS.md", "CLAUDE.md", "tools/tests/x.test.ts", "src/worker/tests/x.test.ts", "cal/src/index.ts", "tools/photos/zenc/README.md"])
    assert.deepEqual(skips(["README.md", file], true), PAGES, file);
  assert.deepEqual(skips(["README.md"], true, "", []), PAGES, "an added or deleted README can move a check that lists the tree");
});

test("a page source, or how CI reads the site, runs everything without a build", () => {
  for (const file of [
    "src/pages/index.html",
    "src/content/README.md",
    "public/robots.txt",
    ".github/workflows/ci.yml",
    "tools/lib/browser-pages.ts",
    "tools/check-browser.ts",
    "config/bun-pin.json",
    "bun.lock",
  ]) {
    assert.notEqual(runAll(["README.md", file]), null, file);
    assert.deepEqual(skips(["README.md", file], true), [], file);
  }
  assert.equal(runAll(["README.md"]), null, "a README waits for the build to answer");
  assert.notEqual(runAll([]), null, "an empty diff proves nothing");
  for (const file of PROSE_CONTRACTS) assert.ok(existsSync(new URL(file, ROOT)), file);
});

test("a type drops the questions it answers and nothing else", () => {
  assert.deepEqual(skips(["src/worker/lens.ts"], false, "feat(lens): x"), ["wire-size"]);
  assert.deepEqual(skips(["src/pages/index.html"], false, "docs: x"), ["wire-size", "cpu-sweep"]);
  assert.deepEqual(skips(["src/pages/index.html", "src/worker/lens.ts"], false, "docs: x"), [], "a docs title doesn't cover Worker code");
  for (const title of ["perf: x", "fix(cal): x", "chore: x", "refactor!: x", "Update things", "feature: x", "toString: x"])
    assert.deepEqual(skips(["src/worker/lens.ts"], false, title), [], title);
});

test("no type can skip validate", () => {
  for (const type of Object.keys(TYPES)) assert.ok(!skips(["src/worker/lens.ts"], false, `${type}: x`).includes("validate"), type);
});

test("the types are the ones config/infra.json labels pull requests with", () => {
  const { repository } = JSON.parse(readFileSync(new URL("config/infra.json", ROOT), "utf8"));
  const labelled = repository.triage.labels.flatMap((l: { name: string; title?: string[] }) => (l.name.startsWith("type: ") ? (l.title ?? []) : []));
  assert.deepEqual(Object.keys(TYPES).sort(), labelled.sort());
});

test("a dictionary roll is known by its paths, and anything beside them ends it", () => {
  const roll = ["cpu-sweep", "controls", "browser-check", "act-check"];
  assert.deepEqual(skips(["src/dict/a-dict/one.js"], false, "chore(dcz): roll"), roll);
  assert.deepEqual(skips(["src/dict/a-dict/one.js", "src/dictation.ts"], false, "chore(dcz): roll the dictionaries onto what production serves"), []);
});

test("a gate that gave no answer skips nothing", () => {
  for (const job of ["validate", "controls", ...PAGES]) {
    const condition = String(ci.jobs[job].if).replace(/^\$\{\{ | \}\}$/g, "");
    // An empty output contains no id. !cancelled() is what lets the job run
    // after a gate that failed, which a bare `needs` would skip.
    const open = `!cancelled() && !contains(needs.served.outputs.skip, ',${job},')`;
    assert.ok(condition.startsWith(open), `${job} must run when the gate has no output`);
    assert.doesNotMatch(condition.slice(open.length), /needs\.|\|\|/, `${job} reads the gate once`);
  }
  const gated = Object.keys(ci.jobs).filter((job) => ci.jobs[job].needs === "served");
  assert.deepEqual(gated.sort(), ["validate", "controls", ...PAGES].sort());
  assert.equal(ci.jobs.served["continue-on-error"], true, "a broken gate must not fail the run promotion waits on");
});

test("the byte table asks the type, and an unanswered question compares", () => {
  const step = yaml("perf-diff.yml").jobs["wire-size"].steps.find((s: { name: string }) => s.name === "Compare");
  const ran = (gate: string) =>
    spawnSync("bash", ["-ec", `bun(){ case "$1" in tools/served-gate.ts) ${gate};; *) echo "ran $1 $2" >&2; : > "${"$"}{@: -1}";; esac; }\n${step.run}`], {
      encoding: "utf8",
      env: { PATH: process.env.PATH, RUNNER_TEMP: temp, GITHUB_STEP_SUMMARY: "/dev/null", MERGE_BASE: "x" },
    });
  const temp = mkdtempSync(join(tmpdir(), "wire-"));
  try {
    const excused = ran("echo 'feat: grows'; return 0");
    assert.equal(excused.status, 0, excused.stderr);
    assert.doesNotMatch(excused.stderr, /perf-snapshot/);
    assert.match(excused.stderr, /head-snapshot/, "a feature still gets its head tags compared");
    assert.match(readFileSync(join(temp, "diff.md"), "utf8"), /not compared \(feat: grows\)/);
    assert.match(ran("return 1").stderr, /perf-snapshot/);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

test("a push compares with production, never with a parent that may be red", () => {
  const step = ci.jobs.served.steps.find((s: { id?: string }) => s.id === "gate");
  assert.equal(step.run, "bun run served:gate ${{ github.event_name == 'pull_request' && 'HEAD^1' || 'origin/production' }}");
});

test("promotion refuses a green run that cut no served manifest", () => {
  const step = yaml("promote-production.yml").jobs.promote.steps.find((s: { id?: string }) => s.id === "fresh");
  const sha = "a".repeat(40);
  const temp = mkdtempSync(join(tmpdir(), "promote-"));
  const stale = (manifests: string, main = sha) => {
    // A file, as on a runner: Linux can't reopen /dev/stdout when it's a socket.
    const output = join(temp, "output");
    writeFileSync(output, "");
    const run = spawnSync("bash", ["-c", `gh(){ case "$2" in *artifacts*) echo "$MANIFESTS";; *) echo "$MAIN";; esac; }\n${step.run}`], {
      encoding: "utf8",
      env: {
        PATH: process.env.PATH,
        RELEASE_SHA: sha,
        MAIN: main,
        MANIFESTS: manifests,
        CI_RUN_ID: "1",
        GITHUB_REPOSITORY: "o/r",
        GITHUB_OUTPUT: output,
      },
    });
    assert.equal(run.status, 0, run.stderr);
    return readFileSync(output, "utf8");
  };
  try {
    assert.equal(stale("1"), "");
    assert.equal(stale("0"), "stale=true\n");
    assert.equal(stale("1", "b".repeat(40)), "stale=true\n");
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});
