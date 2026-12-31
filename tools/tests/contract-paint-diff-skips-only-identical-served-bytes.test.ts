// ── paint:diff skips only when every served byte matches (gotcha 129) ────────
// tools/paint-diff.ts doesn't launch Chrome when servedHash() agrees between the
// two checkouts. The placebo pages exist to catch what a document hash can't
// see (Worker time, Early Hints, post-load fetches), so the hash has to cover
// all of it: a byte changed under any SERVED path must change the hash, or a
// Worker change reads as "nothing could move".
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { SERVED, servedHash } from "../lib/changed-pages.ts";

/** A checkout with one file under each SERVED path (or the path itself, for a file entry), plus a build log. */
function checkout(): string {
  const dir = mkdtempSync(join(tmpdir(), "served-"));
  for (const path of SERVED) {
    const file = /\.[a-z]+$/.test(path) ? path : join(path, "nested/one.txt");
    mkdirSync(dirname(join(dir, file)), { recursive: true });
    writeFileSync(join(dir, file), `bytes of ${file}`);
  }
  writeFileSync(join(dir, ".build/phases.json"), "[]");
  return dir;
}

test("SERVED names the Worker bundle, its sources, its assets, its config, the Counter and the lockfile", () => {
  assert.deepEqual(SERVED, [
    ".build/worker",
    ".build/public",
    ".build/src",
    ".build/cal",
    ".build/serendipity",
    "cloudflare.config.ts",
    "counter/cloudflare.config.ts",
    "tools/lib/site-config.ts",
    "counter/src",
    "bun.lock",
  ]);
});

// The boot code comes from HEAD, but it imports some of each checkout's own tools.
test("SERVED holds every file the boot imports from a checkout", () => {
  const boot = readFileSync("tools/lib/workerd-boot.ts", "utf8");
  const imported = [...boot.matchAll(/import\(join\(root, "([^"]+)"\)\)/g)].map((m) => m[1]);
  assert.ok(imported.length > 0, "control: the boot imports something from the checkout");
  assert.deepEqual(
    imported.filter((path) => !SERVED.includes(path)),
    [],
  );
});

test("two checkouts with the same served bytes agree, whatever the build log says", () => {
  const [a, b] = [checkout(), checkout()];
  try {
    writeFileSync(join(b, ".build/phases.json"), '[{"name":"startup","wallMs":58}]');
    assert.equal(servedHash(a), servedHash(b));
  } finally {
    for (const d of [a, b]) rmSync(d, { recursive: true });
  }
});

test("every served path, changed by one byte, changes the hash", () => {
  for (const path of SERVED) {
    const [a, b] = [checkout(), checkout()];
    try {
      const file = /\.[a-z]+$/.test(path) ? path : join(path, "nested/one.txt");
      writeFileSync(join(b, file), `bytes of ${file}!`);
      assert.notEqual(servedHash(a), servedHash(b), `a change under ${path} read as identical`);
    } finally {
      for (const d of [a, b]) rmSync(d, { recursive: true });
    }
  }
});

test("a renamed file and a missing path both change the hash", () => {
  const [a, b, c] = [checkout(), checkout(), checkout()];
  try {
    renameSync(join(b, ".build/src/nested/one.txt"), join(b, ".build/src/nested/two.txt"));
    writeFileSync(join(b, ".build/src/nested/two.txt"), "bytes of .build/src/nested/one.txt");
    assert.notEqual(servedHash(a), servedHash(b), "a rename read as identical");
    rmSync(join(c, "counter/src"), { recursive: true });
    assert.notEqual(servedHash(a), servedHash(c), "a missing counter/src read as identical");
  } finally {
    for (const d of [a, b, c]) rmSync(d, { recursive: true });
  }
});
