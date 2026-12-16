import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const SCRIPT = new URL("../perf-snapshot.ts", import.meta.url);

type Deployed = { files: number; bytes: number; twins: number; twinBytes: number };

// `deployed: null` stands for a snapshot recorded before the section existed;
// compare() reads a missing field and a null one the same way (`== null`).
const snapshot = (label: string, deployed: Deployed | null) => ({
  schema: 1,
  label,
  subject: label,
  worker: { gzipBytes: 1000, modules: {} },
  assets: {},
  pages: {},
  wire: {},
  dcz: { count: 55, bytes: 1000, dictionaryBrotliBytes: 100 },
  deployed,
});

function compare(t: test.TestContext, base: object, head: object): string {
  const dir = mkdtempSync(join(tmpdir(), "perf-deployed-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "base.json"), JSON.stringify(base));
  writeFileSync(join(dir, "head.json"), JSON.stringify(head));
  return execFileSync(process.execPath, [SCRIPT.pathname, "compare", join(dir, "base.json"), join(dir, "head.json")], { encoding: "utf8" });
}

// The case that motivated the section: PR 2141 stopped shipping 82 twins, and
// every wire-size section read "No change".
test("the performance diff reports dropped twins as fewer deployed files", (t) => {
  const output = compare(
    t,
    snapshot("base", { files: 1200, bytes: 4_194_304, twins: 110, twinBytes: 1_048_576 }),
    snapshot("head", { files: 1118, bytes: 3_407_872, twins: 28, twinBytes: 262_144 }),
  );
  assert.match(output, /\*\*1200 → 1118 \(-82\) files, 4096\.00 KiB → 3328\.00 KiB raw \(-768\.00 KiB\)\*\*/);
  assert.match(output, /Readable `\.src` twins: 110 → 28 \(-82\), 1024\.00 KiB → 256\.00 KiB raw with their precompressed copies\./);
});

test("an unchanged deploy says so in one line, and a moved non-twin file names no twin line", (t) => {
  const same = { files: 1118, bytes: 3_407_872, twins: 28, twinBytes: 262_144 };
  assert.match(compare(t, snapshot("base", same), snapshot("head", same)), /No change\. 1118 files, 3328\.00 KiB raw, 28 of them readable `\.src` twins\./);

  const grown = compare(t, snapshot("base", same), snapshot("head", { ...same, files: 1119, bytes: 3_408_896 }));
  assert.match(grown, /\*\*1118 → 1119 \(\+1\) files/);
  assert.doesNotMatch(grown, /Readable `\.src` twins:/);
});

test("a base snapshot from before the section existed is skipped, not counted as zero", (t) => {
  const output = compare(t, snapshot("base", null), snapshot("head", { files: 1118, bytes: 3_407_872, twins: 28, twinBytes: 262_144 }));
  assert.match(output, /Deployed file count unavailable on one side/);
  assert.doesNotMatch(output, /\+1118/);
});
