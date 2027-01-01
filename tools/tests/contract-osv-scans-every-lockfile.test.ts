// The osv scan is a hand-run command in osv-scanner.toml's header, so a new
// lockfile isn't scanned until someone edits that command. jixel-enc's
// Cargo.lock landed on 2026-11-26 (#1626) and sat outside it for three days,
// and a scan that skips a lockfile still reports "No issues found".
import { repoFiles } from "../lib/repo-files.ts";
import { ROOT, assert, readFile, test } from "./contract-shared.ts";

const LOCKFILE = /(^|\/)(bun\.lock|Cargo\.lock|package-lock\.json|pnpm-lock\.yaml|yarn\.lock|uv\.lock|requirements\.txt)$/;

/**
 * The lockfiles the header's command leaves out, and the ones it names that
 * don't exist (a wrong path makes the scanner exit 127 rather than scan).
 *
 * */
export function unscanned(toml: string, lockfiles: string[]) {
  const named = [...toml.matchAll(/--lockfile\s+(\S+)/g)].map((m) => m[1]);
  return {
    missing: lockfiles.filter((file) => !named.includes(file)),
    stale: named.filter((file) => !lockfiles.includes(file)),
  };
}

test("the osv scan command names every tracked lockfile, and only those", async () => {
  const toml = await readFile(new URL("osv-scanner.toml", ROOT), "utf8");
  const lockfiles = repoFiles().filter((file) => LOCKFILE.test(file) && !file.includes("node_modules/"));
  assert.ok(lockfiles.length >= 5, `found ${lockfiles.length} lockfiles; the walk stopped reaching the tree`);
  assert.deepEqual(unscanned(toml, lockfiles), { missing: [], stale: [] });
});

test("control: a lockfile the command skips, or names wrongly, reads as one", async () => {
  const toml = await readFile(new URL("osv-scanner.toml", ROOT), "utf8");
  const skipped = toml.replace(/\s*--lockfile tools\/photos\/jixel-enc\/Cargo\.lock/, "");
  assert.deepEqual(unscanned(skipped, ["bun.lock", "tools/photos/jixel-enc/Cargo.lock"]), {
    missing: ["tools/photos/jixel-enc/Cargo.lock"],
    stale: ["lens-reader/bun.lock", "tools/photos/zenc/Cargo.lock", "tools/photos/photo-metrics/Cargo.lock", "tools/photos/zensim-score/Cargo.lock"],
  });
});
