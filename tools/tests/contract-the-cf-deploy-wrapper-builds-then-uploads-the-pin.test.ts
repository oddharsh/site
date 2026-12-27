// ── .github/deploy-cf.sh builds, bundles, then runs the pinned cf ───────────
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const ROOT = new URL("../../", import.meta.url);
const SCRIPT = new URL(".github/deploy-cf.sh", ROOT).pathname;

// Run against a fixture tree on a hermetic PATH of stubs, so nothing can fall
// through to a real binary, and every stub logs to one file in call order.
function fixture(withEntry: boolean) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "deploy-cf-")));
  const stub = join(root, "stub");
  mkdirSync(stub);
  symlinkSync(execFileSync("bash", ["-c", "command -v bash"], { encoding: "utf8" }).trim(), join(stub, "bash"));
  const log = join(root, "calls.log");
  for (const name of ["node", "bun", "npx", "bunx"]) {
    // node also records where it ran, which is how an auxiliary Worker's cd shows.
    const where = name === "node" ? `pwd > "${join(root, "node.pwd")}"\n` : "";
    writeFileSync(join(stub, name), `#!/bin/sh\necho "${name} $*" >> "${log}"\n${where}`);
    chmodSync(join(stub, name), 0o755);
  }
  if (withEntry) {
    mkdirSync(join(root, "node_modules/cf/bin"), { recursive: true });
    writeFileSync(join(root, "node_modules/cf/bin/cf"), "");
  }
  mkdirSync(join(root, ".github"));
  writeFileSync(join(root, ".github/install-bun.sh"), "");
  const run = (args: string[], env: Record<string, string> = {}) =>
    spawnSync("bash", [SCRIPT, ...args], { cwd: root, encoding: "utf8", env: { PATH: stub, HOME: root, RUNNER_TEMP: root, ...env } });
  const calls = () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : []);
  const nodeRanIn = () => readFileSync(join(root, "node.pwd"), "utf8").trim();
  return { root, run, calls, nodeRanIn, stub };
}

test("a branch build stages, bundles, then uploads with the pinned cf and --prebuilt", () => {
  const { run, calls } = fixture(true);
  const result = run(["workers", "versions", "create"]);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(calls(), [
    "bun tools/build.ts",
    "bun tools/lib/build-output.ts",
    "node --version",
    "node node_modules/cf/bin/cf workers versions create --prebuilt",
  ]);
});

test("production passes its own arguments through, provisioning off included", () => {
  const { run, calls } = fixture(true);
  assert.equal(run(["deploy", "--provision=false"]).status, 0);
  assert.equal(calls().at(-1), "node node_modules/cf/bin/cf deploy --provision=false --prebuilt");
});

test("an auxiliary Worker is bundled in the repo, then deployed --prebuilt from its own directory with the root's cf", () => {
  const { root, run, calls, nodeRanIn } = fixture(true);
  mkdirSync(join(root, "lwe-ask"));
  const result = run(["deploy", "--provision=false"], { WORKER_DIR: "lwe-ask" });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(calls(), [
    "bun tools/lib/build-output.ts lwe-ask",
    "node --version",
    `node ${root}/node_modules/cf/bin/cf deploy --provision=false --prebuilt`,
  ]);
  assert.equal(nodeRanIn(), join(root, "lwe-ask"));
});

test("an auxiliary Worker refuses anything but deploy --provision=false, before installing or running anything", () => {
  for (const args of [["workers", "versions", "create"], ["deploy"], ["deploy", "--provision"]]) {
    const { root, run, calls } = fixture(true);
    mkdirSync(join(root, "lwe-ask"));
    const result = run(args, { WORKER_DIR: "lwe-ask", SKIP_DEPENDENCY_INSTALL: "true" });
    assert.equal(result.status, 2, args.join(" "));
    assert.equal(result.stderr, `deploy-cf.sh: WORKER_DIR=lwe-ask runs only \`deploy --provision=false\`; got: ${args.join(" ")}\n`);
    assert.deepEqual(calls(), [], args.join(" "));
  }
});

test("Workers Builds installs Lens Reader's separate lockfile before bundling", () => {
  const { root, run, calls, nodeRanIn } = fixture(true);
  const lens = join(root, "lens-reader");
  mkdirSync(lens);
  writeFileSync(join(lens, "bun.lock"), "");
  symlinkSync("/bin/mkdir", join(root, "stub/mkdir"));
  const result = run(["deploy", "--provision=false", "--dry-run"], { WORKER_DIR: "lens-reader", SKIP_DEPENDENCY_INSTALL: "true" });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(calls().slice(-5), [
    "bun install --frozen-lockfile",
    "bun install --frozen-lockfile",
    "bun tools/lib/build-output.ts lens-reader",
    "node --version",
    `node ${root}/node_modules/cf/bin/cf deploy --provision=false --dry-run --prebuilt`,
  ]);
  assert.equal(nodeRanIn(), lens);
});

test("a tree without the pinned cf fails before building, and no arguments fails before anything", () => {
  const missing = fixture(false);
  const result = missing.run(["deploy", "--provision=false"]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /deploy-cf\.sh: node_modules\/cf\/bin\/cf is missing/);

  const bare = fixture(true);
  const none = bare.run([]);
  assert.equal(none.status, 2);
  assert.equal(none.stderr, "deploy-cf.sh: refusing to run cf with no arguments\n");
});

test("a missing node fails rather than publishing under bun", () => {
  const { run, calls, stub } = fixture(true);
  rmSync(join(stub, "node"));
  const result = run(["deploy", "--provision=false"]);
  assert.notEqual(result.status, 0);
  assert.ok(!calls().some((call) => call.includes("node_modules/cf/bin/cf")), calls().join("\n"));
});

test("the wrapper never reaches for a registry fetcher", () => {
  const code = readFileSync(SCRIPT, "utf8").replace(/^\s*#.*$/gm, "");
  for (const fetcher of ["npx", "bunx", "dlx", "bun x"]) assert.ok(!code.includes(` ${fetcher} `), `deploy-cf.sh must not reach for ${fetcher}`);
});

test("Reader's manual deploy forwards dry runs to the prebuilt cf path with provisioning off", () => {
  const { root, calls, nodeRanIn, stub } = fixture(true);
  const cwd = join(root, "lens-reader");
  mkdirSync(cwd);
  symlinkSync(SCRIPT, join(root, ".github/deploy-cf.sh"));
  const { scripts } = JSON.parse(readFileSync(new URL("lens-reader/package.json", ROOT), "utf8"));
  const result = spawnSync("bash", ["-c", scripts.deploy + " --dry-run"], { cwd, env: { PATH: stub, HOME: root }, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(calls(), [
    "bun tools/lib/build-output.ts lens-reader",
    "node --version",
    `node ${root}/node_modules/cf/bin/cf deploy --provision=false --dry-run --prebuilt`,
  ]);
  assert.equal(nodeRanIn(), cwd);
});
