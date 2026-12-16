// The workerd the bare-workerd lane boots and the one compat:pin reads are the
// root package's own exact pin. Both used to resolve through wrangler's
// Miniflare, so a wrangler pin bump changed the runtime under test with no
// workerd line in its diff, and compat-date.ts's fallback read whichever
// workerd@ store directory sorted first (1.20260921.1 on 2026-12-07, against
// 1.20261202.1 under test).
import { ROOT, assert, readFileSync, test } from "./contract-shared.ts";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveWorkerdCompatDate } from "../lib/compat-date.ts";
import { workerdBin } from "../lib/workerd-serve.ts";

const root = fileURLToPath(ROOT);
const ROOT_PIN: unknown = JSON.parse(readFileSync(join(root, "package.json"), "utf8")).devDependencies?.workerd;

function versionOf(packageDir: string): unknown {
  return JSON.parse(readFileSync(join(packageDir, "package.json"), "utf8")).version;
}

test("workerd is an exact root pin, and both resolvers report that version", () => {
  assert.match(String(ROOT_PIN), /^\d+\.\d{8}\.\d+$/);
  assert.equal(versionOf(dirname(dirname(workerdBin()))), ROOT_PIN);
  assert.equal(resolveWorkerdCompatDate(root).workerdVersion, ROOT_PIN);
});

// A tree whose only workerd sits under wrangler's Miniflare, plus a stale
// workerd@ store directory: exactly the two paths the resolvers used to take.
function fakeTree(withRootWorkerd: boolean): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "workerd-root-pin-")));
  const writePackage = (at: string, version: string, date: string) => {
    mkdirSync(join(dir, at, "lib"), { recursive: true });
    writeFileSync(join(dir, at, "package.json"), JSON.stringify({ name: "workerd", version, main: "lib/main.js" }));
    writeFileSync(join(dir, at, "lib", "main.js"), `module.exports = { version: "${version}", compatibilityDate: "${date}" };`);
  };
  writeFileSync(join(dir, "package.json"), "{}");
  writePackage("node_modules/wrangler/node_modules/miniflare/node_modules/workerd", "1.20990101.1", "2099-01-01");
  writePackage("node_modules/.bun/workerd@1.20200101.1/node_modules/workerd", "1.20200101.1", "2020-01-01");
  if (withRootWorkerd) writePackage("node_modules/workerd", "1.20260601.1", "2026-06-01");
  return dir;
}

test("the resolvers take the root's workerd over wrangler's and the store's", () => {
  const dir = fakeTree(true);
  try {
    assert.equal(workerdBin(dir), join(dir, "node_modules", "workerd", "bin", "workerd"));
    assert.deepEqual(resolveWorkerdCompatDate(dir, "2026-12-07"), {
      workerdVersion: "1.20260601.1",
      workerdDate: "2026-06-01",
      target: "2026-06-01",
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("with no root workerd the resolvers fail rather than borrow wrangler's or the store's", () => {
  const dir = fakeTree(false);
  try {
    assert.throws(() => workerdBin(dir), /workerd/);
    assert.throws(() => resolveWorkerdCompatDate(dir, "2026-12-07"), /could not locate installed workerd package/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// Every workerd in the tree is the root pin. Before the `$workerd` override
// (2026-12-07) bun.lock held three: the root's, wrangler's, and 1.20261127.1
// under cf's @cloudflare/runtime-types and its Miniflare. Each is a ~147 MB
// native binary, so a cold install fetched ~440 MB of workerd to run one. The
// same day a `catalog:` override put cf on wrangler's Miniflare, so one
// Miniflare serves both CLIs.
function versionsIn(lockText: string, name: string): string[] {
  return [...new Set([...lockText.matchAll(new RegExp(`\\["${name}@([^"]+)"`, "g"))].map((match) => match[1]))];
}

const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const lockText = readFileSync(join(root, "bun.lock"), "utf8");

test("bun.lock resolves one workerd, the root pin, through an override that follows it", () => {
  assert.equal(manifest.overrides?.workerd, "$workerd");
  assert.deepEqual(versionsIn(lockText, "workerd"), [ROOT_PIN]);
});

test("bun.lock resolves one miniflare, wrangler's own at the wrangler pin's commit", () => {
  assert.equal(manifest.overrides?.miniflare, "catalog:");
  const commit = /@([0-9a-f]{7,40})$/.exec(manifest.catalog.wrangler)?.[1];
  assert.equal(manifest.catalog.miniflare, `https://pkg.pr.new/cloudflare/workers-sdk/miniflare@${commit}`);
  assert.deepEqual(versionsIn(lockText, "miniflare"), [manifest.catalog.miniflare]);
});

test("the version scan sees a second copy under another package", () => {
  const lock = '"workerd": ["workerd@1.20261203.1", ""],\n"miniflare/workerd": ["workerd@1.20261127.1", ""],\n"miniflare": ["miniflare@5.1", ""],';
  assert.deepEqual(versionsIn(lock, "workerd"), ["1.20261203.1", "1.20261127.1"]);
  assert.deepEqual(versionsIn(lock, "miniflare"), ["5.1"]);
});
