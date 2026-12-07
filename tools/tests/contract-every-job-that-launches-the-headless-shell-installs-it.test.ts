// ── every CI job that launches the headless shell installs it ───────────────
//
// paint-diff, check-minify-diff and parity-diff launch Playwright's
// chromium-headless-shell through diffChannel() (tools/lib/browser-channel.ts),
// and no runner image ships it. PR 2131 added the install to the 2 jobs that
// name those tools and missed the controls job, which reaches them through its
// control files; 2 controls failed at launch. This test derives every job that
// can reach a launcher and holds both directions: each one installs the shell
// before its first step that can launch it, and no other job pays the
// 100.8 MiB download.
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { ROOT, assert, test } from "./contract-shared.ts";

const root = fileURLToPath(ROOT);
const read = (path: string) => readFileSync(`${root}${path}`, "utf8");
const INSTALL = /playwright-core install chromium-headless-shell/;

// Bun's YAML parser, spawned so the test runs under node --test too.
const yaml = (path: string) =>
  JSON.parse(
    execFileSync("bun", ["-e", "console.log(JSON.stringify(Bun.YAML.parse(require('node:fs').readFileSync(process.argv[1], 'utf8'))))", `${root}${path}`], {
      encoding: "utf8",
    }),
  );

// The fields this test reads from a workflow or a composite action.
type Step = { run?: string; uses?: string };
const jobsOf = (path: string): Record<string, { steps?: Step[] }> => yaml(path).jobs ?? {};
const actionStepsOf = (path: string): Step[] => yaml(path).runs?.steps ?? [];

const walk = (dir: string): string[] =>
  readdirSync(`${root}${dir}`, { withFileTypes: true }).flatMap((entry) => {
    if (["node_modules", "zenc", "libavif", ".venv", "tests"].includes(entry.name)) return [];
    const path = `${dir}${entry.name}`;
    return entry.isDirectory() ? walk(`${path}/`) : path.endsWith(".ts") ? [path] : [];
  });

// The tools that launch the shell: every caller of diffChannel().
const LAUNCHERS = walk("tools/").filter((path) => path !== "tools/lib/browser-channel.ts" && read(path).includes("diffChannel("));

// Scripts that load a directory of modules at run time, which a search of
// their own source can't follow: `bun run controls` imports every file in
// tools/lib/controls/, and a control that names a launcher runs it.
const REGISTRIES = [{ script: "controls", dir: "tools/lib/controls/" }];

const scripts: Record<string, string> = JSON.parse(read("package.json")).scripts;
const namesLauncher = (text: string) => LAUNCHERS.some((path) => text.includes(path));
const REACHING_SCRIPTS = new Set(Object.keys(scripts).filter((name) => namesLauncher(scripts[name])));
for (const { script, dir } of REGISTRIES) {
  if (readdirSync(`${root}${dir}`).some((name) => name.endsWith(".ts") && namesLauncher(read(`${dir}${name}`)))) REACHING_SCRIPTS.add(script);
}

const reaches = (text: string) =>
  namesLauncher(text) ||
  [...REACHING_SCRIPTS].some((name) => new RegExp(`\\bbun (?:run )?${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\w:-])`).test(text));

// A step's shell text, with a local composite action's run steps inlined.
const stepText = (step: Step): string => {
  if (step.run) return step.run;
  if (step.uses?.startsWith("./.github/actions/")) {
    return actionStepsOf(`${step.uses.slice(2)}/action.yml`)
      .map(stepText)
      .join("\n");
  }
  return "";
};

const jobs = readdirSync(`${root}.github/workflows`)
  .filter((name) => name.endsWith(".yml"))
  .flatMap((file) =>
    Object.entries(jobsOf(`.github/workflows/${file}`)).map(([id, job]) => {
      const texts = (job.steps ?? []).map(stepText);
      return { name: `${file} ${id}`, reach: texts.findIndex(reaches), install: texts.findIndex((text) => INSTALL.test(text)) };
    }),
  );

test("the launchers and the scripts that reach them are the ones diffChannel() serves", () => {
  assert.deepEqual(LAUNCHERS.toSorted(), ["tools/check-minify-diff.ts", "tools/paint-diff.ts", "tools/parity-diff.ts"]);
  assert.deepEqual([...REACHING_SCRIPTS].toSorted(), ["controls", "minify:diff", "paint:diff", "parity:diff"]);
  for (const { script, dir } of REGISTRIES) {
    assert.ok(scripts[script], `package.json has no "${script}" script`);
    assert.ok(existsSync(`${root}${dir}`), `${dir} is gone`);
  }
});

test("each job that can launch the shell installs it first, and no other job does", () => {
  const needing = jobs.filter((job) => job.reach !== -1);
  assert.deepEqual(needing.map((job) => job.name).toSorted(), ["ci.yml controls", "minify-repick.yml repick", "perf-diff.yml paint"]);
  for (const job of needing) {
    assert.notEqual(job.install, -1, `${job.name} can launch the headless shell but never installs it`);
    assert.ok(job.install < job.reach, `${job.name} installs the headless shell after its first step that can launch it`);
  }
  for (const job of jobs.filter((job) => job.reach === -1)) {
    assert.equal(job.install, -1, `${job.name} downloads the headless shell but nothing in it launches one`);
  }
});

test("a step reaches the shell by naming a launcher or a script that runs one", () => {
  assert.equal(reaches('bun run paint:diff "$RUNNER_TEMP/paint-base"'), true);
  assert.equal(reaches("bun run controls -- --shard=1/2"), true);
  assert.equal(reaches("bun tools/check-minify-diff.ts record /tmp/A"), true);
  assert.equal(reaches("bun run controls:list"), false);
  assert.equal(reaches("bun run test"), false);
});
