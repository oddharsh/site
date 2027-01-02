import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { modelInputs } from "../../cal/model/check-code.ts";
import { ROOT, assert, test } from "./contract-shared.ts";

// CI's `model check (ledger)` runs only when a file the model runs changed,
// and that list is modelInputs(), walked from the import graph, so it cannot
// go stale the way a hand-kept path list in ci.yml did.

const root = fileURLToPath(ROOT);

test("the ledger model runs ledger.tla.ts, ledger.ts and the parse helpers it calls, and booking.ts only lends it types", () => {
  const inputs = modelInputs(join(root, "cal/model/ledger.tla.ts")).map((path) => relative(root, path));
  assert.deepEqual(inputs, ["cal/model/ledger.tla.ts", "cal/src/ledger.ts", "src/worker/lib/parse.ts"]);
});

test("a value import is followed and a type-only import is not", () => {
  const dir = mkdtempSync(join(tmpdir(), "model-inputs-"));
  writeFileSync(
    join(dir, "entry.ts"),
    'import { b } from "./b.ts";\nimport type { C } from "./c.ts";\nimport { type D } from "./d.ts";\nexport const e: C | D = b;\n',
  );
  writeFileSync(join(dir, "b.ts"), 'export { f as b } from "./nested/f.ts";\n');
  writeFileSync(join(dir, "c.ts"), "export type C = number;\n");
  writeFileSync(join(dir, "d.ts"), "export type D = string;\n");
  mkdirSync(join(dir, "nested"));
  writeFileSync(join(dir, "nested", "f.ts"), "export const f = 1;\n");
  const inputs = modelInputs(join(dir, "entry.ts")).map((path) => relative(dir, path));
  assert.deepEqual(inputs, ["b.ts", "entry.ts", "nested/f.ts"]);
});

test("a package import fails by name, since --since could not see it change", () => {
  const dir = mkdtempSync(join(tmpdir(), "model-inputs-"));
  writeFileSync(join(dir, "entry.ts"), 'import { x } from "some-package";\nexport const y = x;\n');
  assert.throws(() => modelInputs(join(dir, "entry.ts")), /imports some-package; only relative imports can be tracked/);
});
