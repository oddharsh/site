// ── the build cache returns what the encoder would ──────────────────────────
// tools/lib/build-cache.ts sits in front of every q11 twin and zstd frame the
// build writes. A cache that returned the wrong bytes would ship them, so each
// way an entry could be wrong is pinned here: stale encoder, corrupt file,
// shared in-flight work, and the off switch CI runs with.
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { brotliCompressSync, brotliDecompressSync } from "node:zlib";
import { assert, test } from "./contract-shared.ts";

const { BUILD_CACHE_DIR, buildCache, buildCacheEnabled, seedBuildCache, siblingCache, sourceDigest } = await import("../lib/build-cache.ts");

// A counting brotli encoder: how many inputs actually reached it.
function counted(name = "brotli test") {
  const enc = {
    calls: 0,
    name,
    keyOf: (bytes) => [bytes],
    verify: (bytes, out) => brotliDecompressSync(out).equals(bytes),
    encode: async (items) => {
      enc.calls += items.length;
      return items.map((b) => brotliCompressSync(b));
    },
  };
  return enc;
}
const fresh = () => mkdtempSync(join(tmpdir(), "build-cache-"));
const page = Buffer.from("<p>a page the build would twin</p>".repeat(40));

test("a second build reads the entry the first one wrote, byte for byte", async () => {
  const dir = fresh();
  try {
    const first = counted();
    const [a] = await buildCache({ dir, enabled: true }).many([page], first);
    const second = counted();
    const [b] = await buildCache({ dir, enabled: true }).many([page], second);
    assert.equal(first.calls, 1);
    assert.equal(second.calls, 0, "the second build encoded nothing");
    assert.ok(a.equals(b) && a.equals(brotliCompressSync(page)));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an entry that does not decode to its input is recompressed, never returned", async () => {
  const dir = fresh();
  try {
    await buildCache({ dir, enabled: true }).many([page], counted());
    const [entry] = readdirSync(dir);
    writeFileSync(join(dir, entry), brotliCompressSync(Buffer.from("some other page")));
    const enc = counted();
    const [out] = await buildCache({ dir, enabled: true }).many([page], enc);
    assert.equal(enc.calls, 1, "the foreign entry was a miss");
    assert.ok(brotliDecompressSync(out).equals(page));
    writeFileSync(join(dir, entry), Buffer.from("not brotli at all"));
    const again = counted();
    await buildCache({ dir, enabled: true }).many([page], again);
    assert.equal(again.calls, 1, "a decoder that throws is a miss too");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a different encoder name misses every entry", async () => {
  const dir = fresh();
  try {
    await buildCache({ dir, enabled: true }).many([page], counted("brotli q11 bun@aaaa"));
    const next = counted("brotli q11 bun@bbbb");
    await buildCache({ dir, enabled: true }).many([page], next);
    assert.equal(next.calls, 1, "a new runtime build recompressed");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("identical inputs encode once, in one call or across calls", async () => {
  for (const enabled of [true, false]) {
    const dir = fresh();
    try {
      const cache = buildCache({ dir, enabled });
      const enc = counted();
      const [x, y] = await cache.many([page, Buffer.from(page)], enc);
      const [z] = await Promise.all([cache.many([page], enc), cache.many([page], enc)]).then((r) => r[0]);
      assert.equal(enc.calls, 1, `enabled=${enabled}: one encode for four requests`);
      assert.ok(x.equals(y) && y.equals(z));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test("switched off, the cache never touches the disk", async () => {
  const dir = join(tmpdir(), `build-cache-off-${process.pid}`);
  const enc = counted();
  await buildCache({ dir, enabled: false }).many([page], enc);
  assert.equal(enc.calls, 1);
  assert.throws(() => readdirSync(dir), "no directory was created");
  assert.equal(buildCacheEnabled({ CI: "true" }), false, "GitHub Actions builds cold");
  assert.equal(buildCacheEnabled({ WORKERS_CI: "1" }), false, "Workers Builds builds cold");
  assert.equal(buildCacheEnabled({ BUILD_CACHE: "0" }), false);
  assert.equal(buildCacheEnabled({}), true);
});

test("a cache nobody writes to never makes its directory", () => {
  const top = fresh();
  const cache = (name: string) => `buildCache({ dir: ${JSON.stringify(join(top, name))}, enabled: true })`;
  const load = `const { buildCache } = await import(${JSON.stringify(new URL("../lib/build-cache.ts", import.meta.url).href)})`;
  try {
    // A child, because an mkdir nobody awaits (#1273) is sure to be over only once its process ends.
    const run = spawnSync(process.execPath, ["-e", `${load}; ${cache("idle")}; ${cache("used")}.memo("css", ["a"], () => "a")`], { encoding: "utf8" });
    assert.equal(run.status, 0, run.stderr);
    assert.deepEqual(readdirSync(top), ["used"], "buildCache() started making its directory before any write");
  } finally {
    rmSync(top, { recursive: true, force: true });
  }
});

// ── memo: the minifiers' synchronous form ──────────────────────────────────
// A minified block cannot be decoded back to its input, so memo's guarantees
// are different ones: the name carries what the output depends on, an entry
// carries its own digest, and a throw is never remembered.

test("memo returns a stored minification and refuses a damaged one", () => {
  const dir = fresh();
  try {
    let calls = 0;
    const minify = () => {
      calls++;
      return ".a{color:red}";
    };
    assert.equal(buildCache({ dir, enabled: true }).memo("css v1", [".a { color: red }"], minify), ".a{color:red}");
    assert.equal(buildCache({ dir, enabled: true }).memo("css v1", [".a { color: red }"], minify), ".a{color:red}");
    assert.equal(calls, 1, "the second build read the entry");
    const [entry] = readdirSync(dir);
    writeFileSync(join(dir, entry), readFileSync(join(dir, entry), "utf8").replace("red", "blue"));
    assert.equal(buildCache({ dir, enabled: true }).memo("css v1", [".a { color: red }"], minify), ".a{color:red}");
    assert.equal(calls, 2, "an entry whose text no longer matches its digest is a miss");
    buildCache({ dir, enabled: true }).memo("css v2", [".a { color: red }"], minify);
    assert.equal(calls, 3, "a new tool version or option set misses");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("memo never remembers a failure, and shares within a build with the disk off", () => {
  const dir = join(tmpdir(), `build-cache-memo-off-${process.pid}`);
  const cache = buildCache({ dir, enabled: false });
  let calls = 0;
  const broken = () => {
    calls++;
    throw new Error("parse failed");
  };
  assert.throws(() => cache.memo("js", ["x("], broken));
  assert.throws(() => cache.memo("js", ["x("], broken));
  assert.equal(calls, 2, "the second call failed again rather than reading a remembered result");
  let ok = 0;
  cache.memo("js", ["a()"], () => {
    ok++;
    return "a()";
  });
  cache.memo("js", ["a()"], () => {
    ok++;
    return "a()";
  });
  assert.equal(ok, 1, "a block repeated across pages minifies once, even in CI");
  assert.throws(() => readdirSync(dir), "nothing touched the disk");
});

test("whatever publishes the site is built with the cache off", async () => {
  // BUILD_COMMAND is the build behind Workers Builds (deploy-cf.sh) and both
  // hand deploys; a cache entry must never reach a published byte.
  const { BUILD_COMMAND, siteConfig } = await import("../lib/site-config.ts");
  assert.equal(BUILD_COMMAND, "BUILD_CACHE=0 bun tools/build.ts");
  const deployCf = readFileSync(new URL("../../.github/deploy-cf.sh", import.meta.url), "utf8");
  assert.ok(deployCf.split("\n").includes(BUILD_COMMAND), "deploy-cf.sh must run BUILD_COMMAND on a line of its own");
  const scripts = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")).scripts;
  assert.ok(scripts["deploy:direct"].startsWith(`${BUILD_COMMAND} && `), "deploy:direct must build with BUILD_COMMAND");
  assert.ok(scripts["deploy:version"].startsWith(`${BUILD_COMMAND} && `), "deploy:version must build with BUILD_COMMAND");
  assert.deepEqual((await siteConfig()).build, { command: BUILD_COMMAND }, "workerd-boot.ts runs the projection's build.command");
});

test("prune keeps what this build used, drops stale strangers, and runs at most daily", async () => {
  const { utimesSync, existsSync } = await import("node:fs");
  const dir = fresh();
  try {
    const cache = buildCache({ dir, enabled: true });
    cache.memo("css", ["used"], () => "used");
    const [usedEntry] = readdirSync(dir);
    writeFileSync(join(dir, "stranger"), "x");
    writeFileSync(join(dir, "recent"), "x");
    const old = new Date(Date.now() - 30 * 86_400_000);
    utimesSync(join(dir, usedEntry), old, old); // old, but read by this build
    utimesSync(join(dir, "stranger"), old, old); // old and unused: goes
    assert.equal(await cache.prune(14), 1);
    assert.ok(existsSync(join(dir, usedEntry)), "an entry this build used survives its age");
    assert.ok(!existsSync(join(dir, "stranger")));
    assert.ok(existsSync(join(dir, "recent")), "an unused entry younger than the cutoff stays");
    utimesSync(join(dir, "recent"), old, old);
    assert.equal(await buildCache({ dir, enabled: true }).prune(14), 0, "a second sweep the same day does nothing");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("memoBatch sends only the misses to one produce call, in order", async () => {
  const dir = fresh();
  try {
    const calls: number[][] = [];
    const produce = async (missed: number[]) => {
      calls.push(missed);
      return missed.map((i) => `out ${i}`);
    };
    assert.deepEqual(await buildCache({ dir, enabled: true }).memoBatch("batch test", [["a"], ["b"]], produce), ["out 0", "out 1"]);
    assert.deepEqual(await buildCache({ dir, enabled: true }).memoBatch("batch test", [["a"], ["c"], ["b"]], produce), ["out 0", "out 1", "out 1"]);
    assert.deepEqual(calls, [[0, 1], [1]], "the second call produced only c");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("sourceDigest follows relative imports and refuses a package import", () => {
  const dir = fresh();
  try {
    writeFileSync(join(dir, "entry.ts"), 'import { helper } from "./helper.ts";\nimport { join } from "node:path";\nexport const x = helper + join("a");\n');
    writeFileSync(join(dir, "helper.ts"), "export const helper = 1;\n");
    const before = sourceDigest(join(dir, "entry.ts"));
    assert.equal(sourceDigest(join(dir, "entry.ts")), before, "the same tree digests the same");
    writeFileSync(join(dir, "helper.ts"), "export const helper = 2;\n");
    assert.notEqual(sourceDigest(join(dir, "entry.ts")), before, "an edit to the imported helper changes the digest");
    writeFileSync(join(dir, "entry.ts"), 'import { transform } from "lightningcss";\nexport const y = transform;\n');
    assert.throws(() => sourceDigest(join(dir, "entry.ts")), /imports the package lightningcss; key on its version instead/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("sourceDigest is the same for the same tree at another path", () => {
  const [here, there] = [fresh(), fresh()];
  try {
    for (const dir of [here, there]) {
      writeFileSync(join(dir, "entry.ts"), 'import { helper } from "./helper.ts";\nexport const x = helper;\n');
      writeFileSync(join(dir, "helper.ts"), "export const helper = 1;\n");
    }
    assert.equal(sourceDigest(join(here, "entry.ts")), sourceDigest(join(there, "entry.ts")));
  } finally {
    for (const dir of [here, there]) rmSync(dir, { recursive: true, force: true });
  }
});

// ── a new worktree starts from a sibling's cache ───────────────────────────

// A main checkout at main/ and linked worktrees beside it, laid out as `git
// worktree add` writes them.
function checkouts(names: string[]): string {
  const top = realpathSync(fresh());
  for (const name of names) {
    mkdirSync(join(top, name), { recursive: true });
    if (name === "main") {
      mkdirSync(join(top, "main/.git"));
      continue;
    }
    const gitdir = join(top, "main/.git/worktrees", name);
    mkdirSync(gitdir, { recursive: true });
    writeFileSync(join(gitdir, "commondir"), "../..\n");
    writeFileSync(join(gitdir, "gitdir"), `${join(top, name, ".git")}\n`);
    writeFileSync(join(top, name, ".git"), `gitdir: ${gitdir}\n`);
  }
  return top;
}

async function giveCache(checkout: string, entries: Record<string, string>, writtenAt: number) {
  const { utimesSync } = await import("node:fs");
  const dir = join(checkout, BUILD_CACHE_DIR);
  mkdirSync(dir, { recursive: true });
  for (const [name, text] of Object.entries(entries)) writeFileSync(join(dir, name), text);
  utimesSync(dir, writtenAt, writtenAt);
}

test("the newest finished sibling cache is the one picked", async () => {
  const top = checkouts(["main", "old", "newer", "filling", "fresh"]);
  try {
    assert.equal(await siblingCache(join(top, "fresh")), null, "no sibling has built yet");
    await giveCache(join(top, "main"), { ".pruned": "", a: "main" }, 1_000);
    assert.equal(await siblingCache(join(top, "fresh")), join(top, "main", BUILD_CACHE_DIR), "the main checkout counts");
    await giveCache(join(top, "old"), { ".pruned": "", a: "old" }, 2_000);
    await giveCache(join(top, "newer"), { ".pruned": "", a: "newer" }, 3_000);
    await giveCache(join(top, "filling"), { a: "filling" }, 4_000);
    assert.equal(await siblingCache(join(top, "fresh")), join(top, "newer", BUILD_CACHE_DIR), "a cache no build has finished is passed over");
    assert.equal(await siblingCache(join(top, "newer")), join(top, "old", BUILD_CACHE_DIR), "a checkout never picks itself");
    assert.equal(await siblingCache(join(top, "main")), join(top, "newer", BUILD_CACHE_DIR), "from the main checkout too");
  } finally {
    rmSync(top, { recursive: true, force: true });
  }
});

test("seeding clones a sibling's cache once, and the 2 stay separate", async () => {
  const top = checkouts(["main", "sibling", "fresh"]);
  try {
    await giveCache(join(top, "sibling"), { ".pruned": "", entry: "sibling's" }, 1_000);
    const from = join(top, "sibling", BUILD_CACHE_DIR);
    const to = join(top, "fresh", BUILD_CACHE_DIR);
    // clonefile is macOS only; elsewhere a new checkout starts cold.
    if (process.platform !== "darwin") {
      assert.equal(await seedBuildCache(join(top, "fresh")), null);
      return;
    }
    assert.equal(await seedBuildCache(join(top, "fresh")), from);
    writeFileSync(join(to, "entry"), "fresh's");
    assert.equal(readFileSync(join(from, "entry"), "utf8"), "sibling's", "a write here never reaches the sibling");
    assert.equal(await seedBuildCache(join(top, "fresh")), null, "a checkout with a cache keeps its own");
    assert.equal(readFileSync(join(to, "entry"), "utf8"), "fresh's");
  } finally {
    rmSync(top, { recursive: true, force: true });
  }
});
