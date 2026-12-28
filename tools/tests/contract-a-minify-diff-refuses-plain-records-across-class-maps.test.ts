// ── the minify differential refuses plain records across class maps ─────────
//
// Gotcha 123. A changed pick changes the class names build step 5e mints, so
// records of two picks only compare when every one was made with --classes.
// On 2026-11-28 a plain comparison read 80 of 80 pages as different.
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assert, test } from "./contract-shared.ts";
import { RECORD_META, classTrap, recordMeta } from "../lib/minify-diff-records.ts";
import type { RecordMeta } from "../lib/minify-diff-records.ts";

const off = recordMeta(false, '{"nav-open":"a"}');
const picked = recordMeta(false, '{"nav-open":"b"}');

test("plain records of builds with different class maps are refused", () => {
  const trap = classTrap([
    { dir: "A1", meta: off },
    { dir: "B", meta: picked },
    { dir: "A2", meta: off },
  ]);
  assert.equal(
    trap,
    "these records come from builds with different class maps, and A1, B, A2 ran without --classes, so every page would differ at a renamed class. Record every dir with --classes (gotcha 123).",
  );
});

test("one plain record among --classes records is refused by name", () => {
  const trap = classTrap([
    { dir: "A1", meta: { ...off, classes: true } },
    { dir: "B", meta: picked },
  ]);
  assert.equal(
    trap,
    "these records come from builds with different class maps, and B ran without --classes, so every page would differ at a renamed class. Record every dir with --classes (gotcha 123).",
  );
});

test("--classes records of different class maps compare", () => {
  assert.equal(
    classTrap([
      { dir: "A1", meta: { ...off, classes: true } },
      { dir: "B", meta: { ...picked, classes: true } },
    ]),
    null,
  );
});

test("plain records of one class map compare", () => {
  assert.equal(
    classTrap([
      { dir: "A1", meta: off },
      { dir: "A2", meta: recordMeta(false, '{"nav-open":"a"}') },
    ]),
    null,
  );
});

test("a record made before the meta file existed is not refused", () => {
  assert.equal(
    classTrap([
      { dir: "A1", meta: null },
      { dir: "B", meta: picked },
    ]),
    null,
  );
});

test("the meta digests the class map, and records a build with none as null", () => {
  assert.deepEqual(recordMeta(true, null), { classes: true, classMap: null });
  assert.equal(off.classMap?.length, 16);
  assert.notEqual(off.classMap, picked.classMap);
});

// The CLI, so the refusal is wired into `diff` and not only defined.
function runDiff(metas: { A: RecordMeta; B: RecordMeta }) {
  const scratch = mkdtempSync(join(tmpdir(), "minify-diff-meta-"));
  try {
    for (const [dir, meta] of Object.entries(metas)) {
      mkdirSync(join(scratch, dir));
      writeFileSync(join(scratch, dir, RECORD_META), JSON.stringify(meta));
      const page = { path: "/", steps: [{ step: "load", dom: "<p>same</p>" }], console: [], errors: [], requests: [] };
      writeFileSync(join(scratch, dir, "%2F.json"), JSON.stringify(page));
    }
    return spawnSync(process.execPath, ["tools/check-minify-diff.ts", "diff", join(scratch, "A"), join(scratch, "B")], { encoding: "utf8" });
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

test("check-minify-diff diff exits on plain records across class maps, and compares --classes ones", () => {
  const refused = runDiff({ A: off, B: picked });
  assert.notEqual(refused.status, 0, "diff compared plain records across class maps");
  assert.ok(refused.stderr.includes("Record every dir with --classes (gotcha 123)."), refused.stderr);

  const compared = runDiff({ A: { ...off, classes: true }, B: { ...picked, classes: true } });
  assert.equal(compared.status, 0, compared.stderr);
  assert.ok(compared.stdout.includes("diff: 0 of 1 pages differ"), compared.stdout);
});
