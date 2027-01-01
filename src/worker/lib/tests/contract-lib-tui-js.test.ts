// ── src/worker/lib/tui.ts ────────────────────────────────────────────────────
import { assert, test } from "../../../../tools/tests/contract-shared.ts";
import * as tui from "../tui.ts";

// A fixed-80-column renderer fails SILENTLY. A frame one column wide or narrow
// still returns a string, still serves 200, and just looks subtly wrong; nothing
// throws and no check notices. These pin the width contract instead, because it
// is the property every renderer in that file depends on and none of them state.
//
// The module is pure ON PURPOSE, which is what lets one renderer answer HTTP,
// MCP and `node --test` (see the note at its head).

test("tui width() counts code points, never UTF-16 units", () => {
  // Counting .length instead would make every frame containing an emoji or another
  // astral character render narrow, and photo captions plus third-party page titles
  // both flow through these frames.
  assert.equal(tui.width("abc"), 3);
  assert.equal(tui.width("😀"), 1, "an astral character is ONE column, not two");
  assert.equal("😀".length, 2, "...which is the UTF-16 length this must not use");
  assert.equal(tui.width("a😀b"), 3, "a mixed line sums by code point");
  assert.equal(tui.width(""), 0);
  assert.equal(tui.kv("bytes", null, 40), "bytes".padEnd(18) + "—", "an absent value draws a dash, not 'null'");
});

test("tui fit() is EXACTLY the requested width, whatever went in", () => {
  // fit()'s own docblock promises this and nothing enforced it. Every framed
  // surface (/finger, /radar, /dict, /cache, the /terminal console) is built out
  // of it, so one off-by-one here misaligns every frame on the site at once.
  const cases = [
    ["", "empty"],
    ["short", "under"],
    ["x".repeat(40), "exact"],
    ["x".repeat(200), "over"],
    ["😀".repeat(30), "astral, over"],
    ["a😀b", "mixed"],
  ];
  for (const [text, label] of cases) {
    for (const w of [1, 2, 10, 40, tui.COLS]) {
      assert.equal(tui.width(tui.fit(text, w)), w, `fit(${label}, ${w}) must be exactly ${w} columns`);
    }
  }
});

test("tui truncTo() reserves exactly one column for its ellipsis", () => {
  const long = "x".repeat(50);
  assert.equal(tui.truncTo(long, 10), "x".repeat(9) + "…");
  assert.equal(tui.truncTo("😀".repeat(50), 10), "😀".repeat(9) + "…", "the cut never lands inside a character");
  assert.equal(tui.truncTo("abc", 10), "abc", "a line that fits is returned untouched");
  assert.equal(tui.truncTo(long, 0), "", "a zero-width column truncates to nothing rather than an ellipsis");
});

test("tui wrap() never returns a line wider than the column", () => {
  const w = 24;
  const inputs = [
    "short",
    "a series of perfectly ordinary words that must be broken across several lines",
    "https://example.com/" + "a".repeat(120), // one unbreakable token
    "😀".repeat(80), // astral, unbreakable
    "   collapsing\n\twhitespace   ",
    "",
  ];
  for (const text of inputs) {
    for (const row of tui.wrap(text, w)) {
      assert.ok(Array.from(row).length <= w, `wrap kept a ${Array.from(row).length}-column row in a ${w} column pane: ${row.slice(0, 30)}`);
    }
  }
  assert.deepEqual(tui.wrap("", w), [], "empty input wraps to no lines, not one blank one");
  assert.deepEqual(tui.wrap("   ", w), [], "whitespace-only input too");
});

test("tui table() emits rows that are all exactly the table width", () => {
  const out = tui.table({
    cols: [{ title: "name", width: 20 }, { title: "value" }],
    rows: [
      ["short", "x"],
      ["😀".repeat(30), "y".repeat(90)],
      ["", ""],
    ],
    width: tui.COLS,
  });
  assert.ok(out.length >= 3, "header plus rows");
  for (const line of out) {
    assert.equal(tui.width(line), tui.COLS, "every table row measures the full width");
  }
});

test("tui frameText() is a title, an indented body, and a status, with no trailing space", () => {
  assert.equal(
    tui.frameText({ title: "t", body: [tui.rule(8, "a"), "", "b   "], status: ["one", "two"] }),
    ["t", "", "  ── a ───", "", "  b", "", "  one", "  two"].join("\n"),
  );
  assert.equal(tui.frameText({ title: "t", body: ["b"], status: "" }), "t\n\n  b\n\n", "an empty status still holds its line");
});
