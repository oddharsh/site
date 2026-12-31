// ── Owner secrets compare in constant time, through one gate ─────────────────
import { assert, readFileSync, test } from "../../../../tools/tests/contract-shared.ts";
import { repoFiles } from "../../../../tools/lib/repo-files.ts";
import { inTestsDir } from "../../../../tools/lib/test-roots.ts";

// Owner-only actions (a cache bust, the playlist admin, the census refresh,
// serendipity's sync triggers) gate on a secret from the request. `===` stops
// at the first differing character and so leaks the secret's prefix through
// response timing. lib/http.ts's secretMatches is the one gate: constant time,
// and closed when the binding is unset.

test("secretMatches: equal only when a configured secret matches exactly", async () => {
  const { secretMatches } = await import("../http.ts");
  assert.equal(await secretMatches("s3cret", "s3cret"), true);
  assert.equal(await secretMatches("s3cres", "s3cret"), false, "same length, last character differs");
  assert.equal(await secretMatches("s3cre", "s3cret"), false, "a prefix is not the secret");
  assert.equal(await secretMatches("s3crett", "s3cret"), false, "nor is an extension");
  assert.equal(await secretMatches("café☕", "café☕"), true, "UTF-8 secrets compare cleanly");
  assert.equal(await secretMatches("café🍵", "café☕"), false);
  // Fails closed: a missing binding must never match a missing parameter. The
  // `===` form this replaced was only safe here because each caller remembered
  // to write `env.X &&` in front of it.
  assert.equal(await secretMatches(null, undefined), false);
  assert.equal(await secretMatches(undefined, undefined), false);
  assert.equal(await secretMatches("", ""), false, "an empty secret is an unset one");
  assert.equal(await secretMatches("", undefined), false);
  assert.equal(await secretMatches(null, "s3cret"), false);
});

test("isOwnerBust reads ?bust= against RN_BUST_SECRET, and nothing else", async () => {
  const { isOwnerBust } = await import("../http.ts");
  const env = { RN_BUST_SECRET: "s3cret" };
  assert.equal(await isOwnerBust(new Request("https://aadhar.sh/rn/tracks?bust=s3cret"), env), true);
  assert.equal(await isOwnerBust(new Request("https://aadhar.sh/rn/tracks?bust=s3cres"), env), false);
  assert.equal(await isOwnerBust(new Request("https://aadhar.sh/rn/tracks?secret=s3cret"), env), false, "the admin pages' parameter is not a bust");
  assert.equal(await isOwnerBust(new Request("https://aadhar.sh/rn/tracks?bust="), {}), false, "closed when the secret is unset");
});

test("serendipity's admin gate reads the header or the query, through secretMatches", async () => {
  const { adminRefusal } = await import("../../../../serendipity/serendipity.ts");
  const env = { SYNC_SECRET: "k" };
  assert.equal(await adminRefusal(new Request("https://aadhar.sh/serendipity/sync?key=k"), env), null);
  assert.equal(await adminRefusal(new Request("https://aadhar.sh/serendipity/sync", { headers: { "x-sync-key": "k" } }), env), null);
  assert.equal((await adminRefusal(new Request("https://aadhar.sh/serendipity/sync?key=x"), env))?.status, 403);
  assert.equal((await adminRefusal(new Request("https://aadhar.sh/serendipity/sync"), env))?.status, 403);
  // Control for the fail-closed arm: no binding, no parameter, still refused.
  assert.equal((await adminRefusal(new Request("https://aadhar.sh/serendipity/sync"), {}))?.status, 403);
  assert.equal((await adminRefusal(new Request("https://aadhar.sh/serendipity/sync?key="), { SYNC_SECRET: "" }))?.status, 403);
});

// A bare equality against a secret-shaped binding. Comparisons with undefined,
// null or "" are presence tests and stay legal.
const BARE = /(?:===|!==)\s*env\.[A-Z_]*(?:SECRET|KEY|TOKEN)\b|\benv\.[A-Z_]*(?:SECRET|KEY|TOKEN)\s*(?:===|!==)\s*(?!\s|undefined\b|null\b|""|'')/;

test("no Worker module compares an owner secret with === or !==", () => {
  // Control first: the scanner flags each of the shapes this change removed,
  // and passes the presence test and the gate itself.
  for (const line of [
    'if (env.RN_BUST_SECRET && url.searchParams.get("bust") === env.RN_BUST_SECRET) {',
    'if (!env.RN_BUST_SECRET || url.searchParams.get("bust") !== env.RN_BUST_SECRET) return null;',
    "return !!(env && env.SYNC_SECRET && supplied === env.SYNC_SECRET);",
    "if (env.CENSUS_KEY === refresh) {",
  ])
    assert.ok(BARE.test(line), `the scanner must flag: ${line}`);
  for (const line of ["if (env.CENSUS_KEY === undefined) return;", 'if (secretMatches(url.searchParams.get("bust"), env.RN_BUST_SECRET)) {'])
    assert.ok(!BARE.test(line), `the scanner must pass: ${line}`);

  const files = repoFiles(["src/worker", "cal/src", "serendipity", "counter/src"]).filter((f) => /\.(?:ts|js|mjs)$/.test(f) && !inTestsDir(f));
  assert.ok(files.length > 50, `expected the Worker sources, got ${files.length} files`);
  const hits: any[] = [];
  for (const file of files) {
    readFileSync(file, "utf8")
      .split("\n")
      .forEach((line, i) => {
        if (!/^\s*\/\//.test(line) && BARE.test(line)) hits.push(`${file}:${i + 1}: ${line.trim()}`);
      });
  }
  assert.deepEqual(hits, [], "compare owner secrets with secretMatches (lib/http.ts)");
});
