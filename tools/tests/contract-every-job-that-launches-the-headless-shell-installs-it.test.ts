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
import { readdirSync, readFileSync } from "node:fs";
import { posix } from "node:path";
import { fileURLToPath } from "node:url";
import { CONTROLS, SHELL_TOOLS, browsersFor, shard } from "../lib/controls.ts";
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

// Code only: a comment that names a tool doesn't run it (minify-pick.ts
// documents check-minify-diff.ts in its header and never launches it).
const code = (path: string) =>
  read(path)
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .split("\n")
    .filter((line) => !line.trim().startsWith("//"))
    .join("\n");

const TOOLS = walk("tools/");
const SOURCE = new Map(TOOLS.map((path) => [path, code(path)]));
const resolve = (from: string, relative: string) => posix.normalize(posix.join(posix.dirname(from), relative));

// The tools that launch the shell: every caller of diffChannel().
const LAUNCHERS = TOOLS.filter((path) => path !== "tools/lib/browser-channel.ts" && SOURCE.get(path)?.includes("diffChannel("));

// Value imports (`import type` loads nothing at run time), static or by literal path.
const importsOf = (path: string, source: string) =>
  [...source.matchAll(/^import (?!type\b)[^;]*?from "(\.{1,2}\/[^"]+)"|import\("(\.{1,2}\/[^"]+)"\)/gm)].map((m) => resolve(path, m[1] ?? m[2]));

// A registry: a folder of modules loaded at run time. Every folder a file
// writes relative to itself is resolved to a path; a registry is a folder the
// file both lists and imports from. A folder is written as
//   new URL("./d/", import.meta.url), optionally inside fileURLToPath(), or
//   join()/resolve() of import.meta.dir, import.meta.dirname or __dirname
//   with string-literal segments,
// inline or through a constant. It is listed by readdirSync, readdir, or a
// Bun.Glob's scan or scanSync (given the folder or { cwd }), and imported from
// by an import() whose argument names the constant, joins the same base and
// literal segments ahead of a file name, or starts a template with the
// folder (`./d/${name}`, new URL(`./d/${name}`, import.meta.url)).
// tools/lib/controls.ts is one (FILED_DIR). A folder built from a variable,
// or a loader that imports through a helper, is not recognised.
const BASE = String.raw`(?:import\.meta\.dirname|import\.meta\.dir|__dirname)`;
const segmentsOf = (list: string) => [...list.matchAll(/"([^"]*)"/g)].map((segment) => segment[1]).join("/");

// The relative folders a listing's argument names: a folder URL, or a join of
// only literal segments.
const listedIn = (text: string) => [
  ...[...text.matchAll(/new URL\(\s*"(\.{1,2}\/[^"]*)"\s*,\s*import\.meta\.url\s*\)/g)].map((m) => m[1]),
  ...[...text.matchAll(new RegExp(String.raw`(?:\w+\.)?(?:join|resolve)\(\s*${BASE}\s*((?:,\s*"[^"]*"\s*)+)\)`, "g"))].map((m) => segmentsOf(m[1])),
];

// The relative folders an import()'s argument loads a file from: a folder URL
// ending in a slash, a template that starts with the folder, or a join whose
// literal segments come before a computed file name.
const importedIn = (text: string) => [
  ...[...text.matchAll(/new URL\(\s*"(\.{1,2}\/[^"]*\/)"\s*,\s*import\.meta\.url\s*\)/g)].map((m) => m[1]),
  ...[...text.matchAll(/`(\.{1,2}\/[^`$]*\/)\$\{/g)].map((m) => m[1]),
  ...[...text.matchAll(new RegExp(String.raw`(?:\w+\.)?(?:join|resolve)\(\s*${BASE}\s*((?:,\s*"[^"]*"\s*)+),\s*[\w\`$]`, "g"))].map((m) => segmentsOf(m[1])),
];

// The argument text of each call that `callee` (ending in an open paren)
// matches, read to its balancing close paren.
const callArgs = (source: string, callee: RegExp) =>
  [...source.matchAll(callee)].map((m) => {
    const start = (m.index ?? 0) + m[0].length;
    let depth = 1;
    let end = start;
    for (; end < source.length && depth > 0; end++) {
      if (source[end] === "(") depth++;
      else if (source[end] === ")") depth--;
    }
    return source.slice(start, end - 1);
  });

const registriesOf = (path: string, source: string) => {
  const folder = (relative: string) => `${resolve(path, relative).replace(/\/$/, "")}/`;
  // Constants that hold exactly one folder.
  const constants = new Map(
    [...source.matchAll(/const (\w+) = ([^;\n]+)/g)].flatMap(([, name, value]) => {
      const found = listedIn(value);
      return found.length === 1 ? [[name, folder(found[0])] as const] : [];
    }),
  );
  // A constant counts only as the folder itself: a listing's whole argument or
  // its cwd, and an import's base with nothing joined to it but a computed file
  // name. ROOT in join(ROOT, "src/pages") names some other folder.
  const named = (text: string, patterns: string[]) =>
    [...constants].filter(([name]) => patterns.some((pattern) => new RegExp(pattern.replaceAll("X", name)).test(text))).map(([, dir]) => dir);
  const LISTED_AS = [String.raw`^\s*X\s*$`, String.raw`\bcwd:\s*X\s*[,}]`];
  const IMPORTED_AS = [String.raw`new URL\(\s*\w+\s*,\s*X\s*\)`, String.raw`(?:join|resolve)\(\s*X\s*,\s*\w+\s*\)`, String.raw`\$\{X\}\/\$\{`];
  const listed = new Set(
    callArgs(source, /\breaddir(?:Sync)?\(|\.scan(?:Sync)?\(/g).flatMap((args) => [...listedIn(args).map(folder), ...named(args, LISTED_AS)]),
  );
  const imported = new Set(callArgs(source, /\bimport\(/g).flatMap((args) => [...importedIn(args).map(folder), ...named(args, IMPORTED_AS)]));
  return [...listed].filter((dir) => imported.has(dir)).map((dir) => ({ loader: path, dir }));
};
const REGISTRIES = TOOLS.flatMap((path) => registriesOf(path, SOURCE.get(path) ?? ""));

// Every tool that can end in a launch: a launcher, or a tool that names a
// reaching tool's path in its code, imports one, or loads a registry holding
// one. Grown to a fixed point; each round adds a tool or stops, so it ends
// within one round per tool.
const REACHING = new Set(LAUNCHERS);
for (let round = 0; round <= TOOLS.length; round++) {
  const before = REACHING.size;
  for (const path of TOOLS) {
    if (REACHING.has(path)) continue;
    const source = SOURCE.get(path) ?? "";
    const named = [...REACHING].some((other) => source.includes(other));
    const imported = importsOf(path, source).some((target) => REACHING.has(target));
    const loaded = REGISTRIES.some(
      ({ loader, dir }) => loader === path && TOOLS.some((other) => REACHING.has(other) && posix.dirname(other) === dir.replace(/\/$/, "")),
    );
    if (named || imported || loaded) REACHING.add(path);
  }
  if (REACHING.size === before) break;
  assert.ok(round < TOOLS.length, "the reach closure did not settle");
}

const scripts: Record<string, string> = JSON.parse(read("package.json")).scripts;
const namesReaching = (text: string) => [...REACHING].some((path) => text.includes(path));
const REACHING_SCRIPTS = new Set(Object.keys(scripts).filter((name) => namesReaching(scripts[name])));

// `controls.ts --browsers` prints which browsers a selection launches and exits
// before it runs a check, so the step that asks launches nothing.
const ASKS = /bun tools\/controls\.ts --browsers\b/g;
const reaches = (step: string) => {
  const text = step.replace(ASKS, "");
  return (
    namesReaching(text) ||
    [...REACHING_SCRIPTS].some((name) => new RegExp(`\\bbun (?:run )?${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\w:-])`).test(text))
  );
};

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

test("the launchers, the registry and the scripts that reach them are derived from the code", () => {
  assert.deepEqual(LAUNCHERS.toSorted(), ["tools/check-minify-diff.ts", "tools/paint-diff.ts", "tools/parity-diff.ts"]);
  assert.deepEqual(REGISTRIES, [{ loader: "tools/lib/controls.ts", dir: "tools/lib/controls/" }]);
  assert.ok(REACHING.has("tools/lib/controls.ts"), "the controls registry holds controls that run a launcher");
  assert.ok(REACHING.has("tools/controls.ts"), "tools/controls.ts imports the registry");
  assert.ok(!REACHING.has("tools/minify-pick.ts"), "minify-pick names check-minify-diff.ts only in comments");
  // controls:fit imports the registry for its ids and cost model and runs no control.
  assert.deepEqual([...REACHING_SCRIPTS].toSorted(), ["controls", "controls:fit", "minify:diff", "paint:diff", "parity:diff"]);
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

test("a registry is recognised in each folder and listing form, and only when it imports what it lists", () => {
  const at = "tools/lib/x.ts";
  assert.deepEqual(registriesOf(at, 'const D = new URL("./plugins/", import.meta.url);\nfor (const n of readdirSync(D)) await import(new URL(n, D).href);'), [
    { loader: at, dir: "tools/lib/plugins/" },
  ]);
  assert.deepEqual(
    registriesOf(at, 'const D = fileURLToPath(new URL("../steps", import.meta.url));\nfor (const n of await readdir(D)) await import(join(D, n));'),
    [{ loader: at, dir: "tools/steps/" }],
  );
  assert.deepEqual(registriesOf(at, 'const D = join(import.meta.dir, "a", "b");\nfor (const n of readdirSync(D)) await import(`${D}/${n}`);'), [
    { loader: at, dir: "tools/lib/a/b/" },
  ]);
  assert.deepEqual(
    registriesOf(at, 'const D = path.resolve(__dirname, "hooks");\nfor (const n of new Bun.Glob("*.ts").scanSync({ cwd: D })) await import(join(D, n));'),
    [{ loader: at, dir: "tools/lib/hooks/" }],
  );
  assert.deepEqual(
    registriesOf(at, 'const D = join(import.meta.dirname, "hooks");\nfor await (const n of new Bun.Glob("*.ts").scan(D)) await import(join(D, n));'),
    [{ loader: at, dir: "tools/lib/hooks/" }],
  );
  // Inline in the listing call, and in the import.
  assert.deepEqual(
    registriesOf(at, 'for (const n of readdirSync(new URL("./plugins/", import.meta.url))) await import(new URL(`./plugins/${n}`, import.meta.url).href);'),
    [{ loader: at, dir: "tools/lib/plugins/" }],
  );
  assert.deepEqual(registriesOf(at, 'for (const n of readdirSync(join(import.meta.dir, "steps"))) await import(join(import.meta.dir, "steps", n));'), [
    { loader: at, dir: "tools/lib/steps/" },
  ]);
  assert.deepEqual(
    registriesOf(at, 'for (const n of new Bun.Glob("*.ts").scanSync({ cwd: join(import.meta.dirname, "hooks") })) await import(`./hooks/${n}`);'),
    [{ loader: at, dir: "tools/lib/hooks/" }],
  );
  // Listed through a constant, imported inline: the same folder either way.
  assert.deepEqual(registriesOf(at, 'const D = join(import.meta.dir, "hooks");\nfor (const n of readdirSync(D)) await import(`./hooks/${n}`);'), [
    { loader: at, dir: "tools/lib/hooks/" },
  ]);
  // Listing one folder and importing from another is no registry.
  assert.deepEqual(registriesOf(at, 'for (const n of readdirSync(join(import.meta.dir, "specs"))) await import(join(import.meta.dir, "steps", n));'), []);
  // A root constant joined to different subfolders names neither (check-page-contracts.ts).
  assert.deepEqual(
    registriesOf(
      at,
      'const ROOT = new URL("../", import.meta.url).pathname;\nawait readdir(join(ROOT, "src/pages"));\nawait import(join(ROOT, "src/worker", m));',
    ),
    [],
  );
  // Listing a folder without importing from it reads data, not modules.
  assert.deepEqual(registriesOf(at, 'const D = join(import.meta.dir, "fixtures");\nfor (const n of readdirSync(D)) readFileSync(join(D, n));'), []);
  // A folder built from a variable can't be resolved, so it isn't claimed.
  assert.deepEqual(registriesOf(at, "const D = join(import.meta.dir, name);\nfor (const n of readdirSync(D)) await import(join(D, n));"), []);
});

test("a step reaches the shell by naming a launcher or a script that runs one", () => {
  assert.equal(reaches('bun run paint:diff "$RUNNER_TEMP/paint-base"'), true);
  assert.equal(reaches("bun run controls -- --shard=1/2"), true);
  assert.equal(reaches("bun tools/check-minify-diff.ts record /tmp/A"), true);
  assert.equal(reaches("bun run controls:list"), false);
  assert.equal(reaches("needed=$(bun tools/controls.ts --browsers --shard=1/2)"), false);
  assert.equal(reaches("bun tools/controls.ts --shard=1/2"), true);
  assert.equal(reaches("bun run test"), false);
});

test("a controls shard installs the browsers its controls launch, and no others", () => {
  assert.deepEqual(SHELL_TOOLS, LAUNCHERS.toSorted(), "browsersFor looks for every tool that launches the shell");
  const by = (id: string) => CONTROLS.filter((c) => c.id === id);
  assert.deepEqual(browsersFor(by("access-select-as-wide-as-its-option")), ["webkit"]);
  assert.deepEqual(browsersFor(by("minify-diff-walks-an-empty-event-pool")), ["chromium-headless-shell"]);
  assert.deepEqual(browsersFor(by("new-type-error")), []);
  assert.deepEqual(browsersFor([]), []);
  // Every check stays whole in one shard, so exactly one shard needs WebKit.
  const shards = [1, 2].map((i) => browsersFor(shard(CONTROLS, i, 2)));
  assert.equal(shards.filter((needed) => needed.includes("webkit")).length, 1);

  // ci.yml asks for the shard it is about to run, and gates each install on the answer.
  const steps: (Step & { name?: string; if?: string; env?: Record<string, string> })[] = jobsOf(".github/workflows/ci.yml").controls.steps ?? [];
  const named = (name: string) => {
    const step = steps.find((s) => s.name === name);
    assert.ok(step, `the controls job has no step named ${name}`);
    return step;
  };
  const ask = named("Name the browsers this shard launches");
  const plant = named("Plant each guard's defect");
  assert.equal(ask.env?.PICK, plant.env?.PICK, "the browsers are named for a different selection than the one planted");
  assert.match(ask.run ?? "", /--browsers --shard=\$\{\{ matrix\.shard \}\} \$PICK/);
  assert.equal(named("Install the headless shell").if, "contains(steps.browsers.outputs.needed, 'chromium-headless-shell')");
  assert.equal(named("Install WebKit").if, "contains(steps.browsers.outputs.needed, 'webkit')");
});
