// ── .github/deploy-cf.sh builds, bundles, then runs the pinned cf ───────────
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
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
    writeFileSync(join(stub, name), `#!/bin/sh\necho "${name} $*" >> "${log}"\n`);
    chmodSync(join(stub, name), 0o755);
  }
  if (withEntry) {
    mkdirSync(join(root, "node_modules/cf/bin"), { recursive: true });
    writeFileSync(join(root, "node_modules/cf/bin/cf"), "");
  }
  const run = (args: string[]) => spawnSync("bash", [SCRIPT, ...args], { cwd: root, encoding: "utf8", env: { PATH: stub, HOME: root } });
  const calls = () => readFileSync(log, "utf8").trim().split("\n");
  return { run, calls };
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

test("the wrapper never reaches for a registry fetcher", () => {
  const code = readFileSync(SCRIPT, "utf8").replace(/^\s*#.*$/gm, "");
  for (const fetcher of ["npx", "bunx", "dlx", "bun x"]) assert.ok(!code.includes(` ${fetcher} `), `deploy-cf.sh must not reach for ${fetcher}`);
});
