import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkBun, dependencyProblems } from "../doctor.ts";
import { assert, test } from "./contract-shared.ts";

test("doctor reports all missing and stale installs without confusing source pins with versions", () => {
  const dir = mkdtempSync(join(tmpdir(), "site-doctor-"));
  try {
    const write = (name: string, version: string) => {
      const dest = join(dir, "node_modules", name);
      mkdirSync(dest, { recursive: true });
      writeFileSync(join(dest, "package.json"), JSON.stringify({ version }));
    };
    writeFileSync(
      join(dir, "package.json"),
      JSON.stringify({ devDependencies: { workerd: "1.20260101.0", "@scope/tool": "2.0.0", other: "github:owner/repo#abc" } }),
    );
    write("workerd", "1.20250101.0");
    write("other", "0.0.0");
    assert.deepEqual(dependencyProblems(dir), ["workerd expected 1.20260101.0, found 1.20250101.0", "@scope/tool missing or unreadable"]);
    write("@scope/tool", "2.0.0");
    write("workerd", "1.20260101.0");
    assert.deepEqual(dependencyProblems(dir), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("doctor rejects a different Bun revision even with the same version number", () => {
  const pin = "1.2.3-canary.20260101.1+abcdef0";
  assert.throws(() => checkBun(pin, { version: "1.2.3", revision: "1234567" }), /running revision/);
  checkBun(pin, { version: "1.2.3", revision: "abcdef0123" });
});
