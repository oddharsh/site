// ── a bump's report covers every lane, and never says nothing by mistake ────
import { assert, test } from "./contract-shared.ts";
import { commandRows, defaultLines, flagNews, isSurface, parseFlags, rowChanges, schemaRows, surfaceOf } from "../lib/upstream-surface.ts";
import type { Row } from "../lib/upstream-surface.ts";
import { fence, foldRepeats, parsePins, pinMoves, releasesBetween, render, taggedVersion } from "../lib/whats-new.ts";
import type { Entry, Pin } from "../lib/whats-new.ts";

const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);

test("an absent pin file contributes no pins, but malformed TOML still fails", () => {
  assert.deepEqual(parsePins("tools/photos/example/Cargo.lock", null), []);
  assert.deepEqual(parsePins("package.json", null), []);
  assert.throws(() => parsePins("Cargo.lock", "{}"), /toml:/);
});

test("each file that holds a pin gives it up", () => {
  const manifest = JSON.stringify({
    devDependencies: { cf: "1.2.0", wrangler: "catalog:", timbrado: `github:oddharsh/timbrado#${SHA_A}` },
    catalog: { wrangler: "https://pkg.pr.new/cloudflare/workers-sdk/wrangler@f11045e" },
  });
  assert.deepEqual(parsePins("package.json", manifest), [
    { kind: "npm", name: "cf", version: "1.2.0" },
    { kind: "git", name: "oddharsh/timbrado", version: SHA_A, label: "aaaaaaaaa" },
    { kind: "preview", name: "wrangler", version: "f11045e" },
  ]);
  assert.deepEqual(parsePins("config/bun-pin.json", '{"bun":"1.5.0"}'), [{ kind: "bun", name: "bun", version: "1.5.0" }]);
  assert.deepEqual(parsePins("cloudflare.config.ts", '  compatibilityDate: "2026-12-09",\n'), [
    { kind: "compat", name: "compatibility date", version: "2026-12-09" },
  ]);
  assert.deepEqual(
    parsePins(
      ".github/workflows/x.yml",
      `      - uses: actions/checkout@${SHA_A} # v7.0.1\n      - uses: "github/codeql-action/init@${SHA_B}"\n      - uses: ./.github/actions/setup-bun\n`,
    ),
    [
      { kind: "action", name: "actions/checkout", version: SHA_A, label: "v7.0.1" },
      { kind: "action", name: "github/codeql-action", version: SHA_B, label: "bbbbbbbbb" },
    ],
  );
});

// Dependabot moved cc 1.14.0 to 1.15.0 on 2026-12-21 by editing Cargo.lock
// alone, so a reader of Cargo.toml would have reported no bump.
test("a crate is read from the lock, and only when this repo names it", () => {
  const lock = `[[package]]\nname = "zenc"\nversion = "0.2.0"\ndependencies = [\n "cc",\n "halflight",\n]\n
[[package]]\nname = "cc"\nversion = "1.15.0"\nsource = "registry+https://github.com/rust-lang/crates.io-index"\ndependencies = [\n "shlex",\n]\n
[[package]]\nname = "shlex"\nversion = "1.3.0"\nsource = "registry+https://github.com/rust-lang/crates.io-index"\n
[[package]]\nname = "halflight"\nversion = "0.1.0"\nsource = "git+https://github.com/oddharsh/halflight.git?rev=${SHA_A}#${SHA_A}"\n`;
  assert.deepEqual(parsePins("tools/photos/zenc/Cargo.lock", lock), [
    { kind: "crate", name: "cc", version: "1.15.0" },
    { kind: "git", name: "oddharsh/halflight", version: SHA_A, label: "aaaaaaaaa" },
  ]);
});

test("a move is a version that changed, never a dependency that arrived or left", () => {
  const pin = (name: string, version: string): Pin => ({ kind: "npm", name, version });
  assert.deepEqual(
    pinMoves([pin("cf", "1.2.0"), pin("acorn", "8.0.0"), pin("gone", "1.0.0")], [pin("cf", "1.4.0"), pin("acorn", "8.0.0"), pin("new", "1.0.0")]),
    [{ kind: "npm", name: "cf", from: pin("cf", "1.2.0"), to: pin("cf", "1.4.0") }],
  );
});

test("a release tag belongs to one package of a monorepo", () => {
  assert.equal(taggedVersion("cf@1.4.0", "cf"), "1.4.0");
  assert.equal(taggedVersion("crates_v0.164.0", "oxc-minify"), "0.164.0");
  assert.equal(taggedVersion("oxlint_v1.99.0", "oxc-minify"), null);
  assert.equal(taggedVersion("bun-v1.5.0", "bun"), "1.5.0");
  assert.equal(taggedVersion("v3.5.0", "actions/create-github-app-token"), "3.5.0");
  assert.equal(taggedVersion("create-cloudflare@3.0.0", "@cloudflare/config"), null);
});

test("a bump crosses every release after the old version, up to the new one", () => {
  const releases = ["1.5.0", "1.4.0", "1.3.0", "1.2.0", "1.1.0"].map((v) => ({ tag: `cf@${v}`, body: "", url: "" }));
  assert.deepEqual(
    releasesBetween(releases, "cf", "1.2.0", "1.4.0").map((release) => release.tag),
    ["cf@1.3.0", "cf@1.4.0"],
  );
});

const FLAGS = `struct CompatibilityFlags {
  sendUsvString @1 :Bool
      $compatEnableFlag("send_usv_string")
      $compatDisableFlag("send_legacy_string")
      $compatEnableDate("2027-01-26");
  # Sends U+FFFD for an
  #
  # unpaired surrogate.

  obsolete2 @2 :Bool;

  oddlySpaced @3: Bool
      $compatEnableFlag("oddly_spaced")
      $experimental;
}
`;

test("the flag table keeps each live flag with its date and its reason", () => {
  assert.deepEqual(parseFlags(FLAGS), [
    { on: "send_usv_string", off: "send_legacy_string", date: "2027-01-26", experimental: false, why: "Sends U+FFFD for an\n\nunpaired surrogate." },
    { on: "oddly_spaced", off: null, date: null, experimental: true, why: "" },
  ]);
});

test("a flag the parser can't read stops the report instead of vanishing from it", () => {
  assert.throws(() => parseFlags(FLAGS.replace("@3: Bool", "@3 :Toggle")), /read 1 of 2 compatibility flags/);
});

test("a date bump turns on the flags dated after the old date, through the new one", () => {
  const flag = (on: string, date: string | null) => ({ on, off: null, date, experimental: false, why: "" });
  const next = [flag("at_from", "2026-12-09"), flag("later", "2027-01-26"), flag("at_to", "2026-12-17"), flag("next_day", "2026-12-18"), flag("opt_in", null)];
  const news = flagNews([flag("later", null), ...next.filter((f) => f.on !== "later" && f.on !== "opt_in")], next, { from: "2026-12-09", to: "2026-12-17" });
  assert.deepEqual(
    news.turnedOn.map((f) => f.on),
    ["at_to"],
  );
  assert.deepEqual(
    news.onDeck.map((f) => f.on),
    ["next_day", "later"],
  );
  assert.deepEqual(
    news.added.map((f) => f.on),
    ["opt_in"],
  );
  assert.deepEqual(
    news.changed.map(({ after }) => after.on),
    ["later"],
  );
});

test("a setting is matched by name, so a reworded description is silent", () => {
  const options = (page: object[]) => JSON.stringify({ commands: [{ command: "cf kv list", summary: "List keys", arguments: [], options: page }] });
  const before = commandRows(
    options([
      { name: "page", type: "number", description: "Page." },
      { name: "gone", type: "string" },
    ]),
  );
  const after = commandRows(
    options([
      { name: "page", type: "number", description: "The page." },
      { name: "ns", type: "string", required: true, default: "x", description: "Namespace." },
    ]),
  );
  assert.deepEqual(rowChanges(before, after), ['+ cf kv list --ns string required default="x" # Namespace.', "- cf kv list --gone string"]);
});

test("one decision made in many places is one line, and a new command stands for its options", () => {
  const row = (parent: string | null, signature: string): Row => ({ parent, signature, why: "" });
  const before = new Map([
    ["a", row(null, "")],
    ["a --page", row("a", "number")],
    ["b", row(null, "")],
    ["b --page", row("b", "number")],
  ]);
  const after = new Map([
    ["a", row(null, "")],
    ["a --page", row("a", "number default=1")],
    ["b", row(null, "")],
    ["b --page", row("b", "number default=1")],
    ["c", row(null, "")],
    ["c --x", row("c", "string")],
  ]);
  assert.deepEqual(rowChanges(before, after), ["+ c (1 setting)", "~ --page: number -> number default=1 (2 places, first a --page)"]);
});

test("a config schema gives a row per key, defaults included", () => {
  const schema = JSON.stringify({
    definitions: { Raw: { properties: { limits: { type: "object", properties: { cpu_ms: { type: "number", default: 10, description: "CPU." } } } } } },
  });
  assert.deepEqual(
    [...schemaRows(schema)],
    [
      ["Raw", { parent: null, signature: "", why: "" }],
      ["Raw.limits", { parent: "Raw", signature: "object", why: "" }],
      ["Raw.limits.cpu_ms", { parent: "Raw.limits", signature: "number default=10", why: "CPU." }],
    ],
  );
});

test("a package's surface is its declarations, and its own version is not one", () => {
  const manifest = JSON.stringify({ name: "x", version: "2.0.0", scripts: { build: "make" }, dependencies: { "x-linux": "2.0.0", y: "1.0.0" } });
  assert.deepEqual(
    surfaceOf("package/package.json", () => manifest),
    {
      path: "package.json",
      kind: "api",
      text: '{\n  "dependencies": {\n    "x-linux": "<this version>",\n    "y": "1.0.0"\n  }\n}\n',
    },
  );
  assert.deepEqual(
    surfaceOf("cc-1.15.0/src/lib.rs", () => "fn hidden() {}\n    pub fn flag(&mut self) -> &mut Self {\n"),
    {
      path: "src/lib.rs",
      kind: "api",
      text: "pub fn flag(&mut self) -> &mut Self {\n",
    },
  );
  assert.equal(
    surfaceOf("package/dist/index.js", () => "x"),
    null,
  );
});

test("a catalogue whose format moved stops the report instead of reading as unchanged", () => {
  assert.throws(() => surfaceOf("package/dist/_meta/commands.json", () => '{"entries":[]}'), /commands\.json parsed to 0 settings/);
  assert.equal(isSurface("package/dist/_meta/commands.json"), true);
  assert.equal(isSurface("package/dist/index.js"), false);
});

test("the default lines are the changed ones that talk about a default", () => {
  assert.deepEqual(defaultLines("--- a.d.ts\n+++ a.d.ts\n context default\n-   * @default 1\n+   * @default 2\n+export default x;"), [
    "-   * @default 1",
    "+   * @default 2",
  ]);
});

test("upstream text can't close its fence", () => {
  assert.equal(fence("a\n````\n@someone #12", "text"), "`````text\na\n````\n@someone #12\n`````");
});

const entry = (name: string, blocks: Entry["blocks"]): Entry => ({
  move: { kind: "npm", name, from: { kind: "npm", name, version: "1.0.0" }, to: { kind: "npm", name, version: "1.1.0" } },
  repo: null,
  facts: [],
  blocks,
});

test("two packages from one repository print their shared commits once", () => {
  const commits = { title: "Commit subjects: 2 of 2", lang: "text" as const, text: "one\ntwo" };
  const own = { title: "Types, exports and options: 1 file changed", lang: "diff" as const, text: "+x" };
  const [first, second] = foldRepeats([entry("miniflare", [commits]), entry("wrangler", [own, commits])]);
  assert.deepEqual(first.blocks, [commits]);
  assert.deepEqual(second.blocks, [own]);
  assert.deepEqual(second.facts, ["Same as miniflare above: commit subjects."]);
});

test("a comment is cut to fit and says what it left out", () => {
  const lines = Array.from({ length: 1000 }, (_, i) => `line ${i}`).join("\n");
  const entries = [entry("cf", [{ title: "Notes", lang: "text", text: lines }])];
  const full = render(entries, { command: "x" });
  const cut = render(entries, { command: "x", charsMax: 3000 });
  assert.ok(full.includes("line 999\n") && !full.includes("more lines in the full report"));
  assert.ok(cut.length <= 3000);
  assert.ok(cut.includes("line 199\n... 800 more lines in the full report"));
  assert.throws(() => render(entries, { command: "x", charsMax: 10 }), /past the limit of 10/);
});
