// A Markdown twin's table cells are escaped for GFM, and the escape is correct
// for a reason no reader can see from the line: a table cell is unescaped TWICE
// (the table stage resolves `\|`, then inline parsing resolves `\\`), so the
// right number of backslashes to emit depends on how many the cell already
// carries. CodeQL's js/incomplete-sanitization reads it as a missing backslash
// escape and is wrong here; the long argument is at renderTable.
//
// This pins the BYTES rather than the reasoning. Each expectation below was
// rendered through GitHub's own GFM renderer on 2026-08-24 and came back as the
// source content, so a refactor that "fixes" the escape has to explain why these
// moved. The renderer is not reachable from the suite (no network), which is why
// the measurement is recorded as constants and the recipe is written down here:
//
//   gh api /markdown -f mode=gfm -f text="$(cat table.md)"
import { test } from "node:test";
import assert from "node:assert/strict";
import { readDocument } from "../lib/html-to-md.ts";

// [label, cell content, expected TEXT-cell markdown, expected CODE-cell markdown]
// The last two columns are what GFM must receive to render the second column back.
const CASES = [
  ["plain pipe", "x|y", "x\\|y", "`x\\|y`"],
  ["backslash + pipe", "i\\|j", "i\\\\\\|j", "`i\\\\|j`"],
  ["2 backslash + pipe", "m\\\\|n", "m\\\\\\\\\\|n", "`m\\\\\\|n`"],
  ["lone backslash", "g\\h", "g\\\\h", "`g\\h`"],
  ["trailing backslash", "t\\", "t\\\\", "`t\\`"],
];

const twin = (cells) => readDocument(`<html><body><div class="content"><table><tr><th>a</th><th>b</th></tr>${cells}</tr></table></div></body></html>`).body;

test("table cells escape pipes for GFM's two-stage unescape", () => {
  for (const [label, content, wantText, wantCode] of CASES) {
    const body = twin(`<tr><td>${content}</td><td><code>${content}</code></td>`);
    const row = body.split("\n").at(-1);
    assert.equal(row, `| ${wantText} | ${wantCode} |`, label);
  }
});
