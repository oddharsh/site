// ── bun audit covers every tracked bun.lock (gotcha 146) ───────────────────
// lens-reader/ sits outside the root workspace on purpose, so a bare `bun audit`
// at the repo root skips lens-reader/bun.lock completely. Both `deps:audit` in
// package.json and the nightly Audit step in .github/workflows/deps-pin.yml must
// audit every tracked bun.lock directory, mirroring contract-osv-scans-every-lockfile.
import { dirname } from "node:path";
import { repoFiles } from "../lib/repo-files.ts";
import { ROOT, assert, readFile, test } from "./contract-shared.ts";

/** Directories audited by `bun audit` invocations in a shell snippet. */
export function auditedDirs(snippet: string): string[] {
  const dirs = new Set<string>();
  for (const m of snippet.matchAll(/\bbun\s+audit\b([^\n;&|]*)/g)) {
    const rest = m[1] ?? "";
    const cwd = rest.match(/--cwd(?:=|\s+)(\S+)/);
    dirs.add(cwd ? cwd[1].replace(/^["']|["']$/g, "").replace(/\/+$/, "") || "." : ".");
  }
  return [...dirs].sort();
}

export function auditGaps(snippet: string, lockfiles: string[]) {
  const expected = [...new Set(lockfiles.map((f) => dirname(f)))].sort();
  const actual = auditedDirs(snippet);
  return {
    missing: expected.filter((d) => !actual.includes(d)),
    stale: actual.filter((d) => !expected.includes(d)),
  };
}

test("deps:audit and deps-pin.yml audit every tracked bun.lock (gotcha 146)", async () => {
  const lockfiles = repoFiles().filter((f) => /(^|\/)bun\.lock$/.test(f) && !f.includes("node_modules/"));
  assert.ok(lockfiles.length >= 2, `found only ${lockfiles.length} bun.lock file(s); the walk stopped reaching the tree`);

  const pkg = JSON.parse(await readFile(new URL("package.json", ROOT), "utf8")) as { scripts?: Record<string, string> };
  const script = pkg.scripts?.["deps:audit"] ?? "";
  assert.deepEqual(auditGaps(script, lockfiles), { missing: [], stale: [] }, `package.json deps:audit gap for ${lockfiles.join(", ")}`);

  const yml = await readFile(new URL(".github/workflows/deps-pin.yml", ROOT), "utf8");
  const auditStep = yml.match(/- name: Audit\n[\s\S]*?(?=\n\s+- name:|\n\s*[a-z]+:\n|$)/)?.[0] ?? "";
  assert.ok(auditStep.includes("bun audit"), "deps-pin.yml has no Audit step running bun audit");
  assert.deepEqual(auditGaps(auditStep, lockfiles), { missing: [], stale: [] }, `deps-pin.yml Audit step gap for ${lockfiles.join(", ")}`);
});

test("CONTROL: dropping --cwd lens-reader or naming a stale dir is reported", () => {
  assert.deepEqual(auditGaps("bun audit", ["bun.lock", "lens-reader/bun.lock"]), {
    missing: ["lens-reader"],
    stale: [],
  });
  assert.deepEqual(auditGaps("bun audit && bun audit --cwd ghost", ["bun.lock"]), {
    missing: [],
    stale: ["ghost"],
  });
});
