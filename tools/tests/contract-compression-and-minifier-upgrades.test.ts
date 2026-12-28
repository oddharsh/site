// ── multi-scale dictionary trimming and block-boundary HTML minification ────
import { assert, test } from "./contract-shared.ts";
import { zstdDecompressSync } from "node:zlib";
import { zstdDictionaryFrame } from "../lib/dcz.ts";
import { trainFamilyDictionary } from "../lib/family-trainer.ts";
import { minifyHtml } from "../lib/html-minify.ts";

function seededBytes(seed: number, length: number): Buffer {
  const out = Buffer.alloc(length);
  let x = seed >>> 0 || 1;
  for (let i = 0; i < length; i++) {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    out[i] = 0x20 + ((x >>> 0) % 95);
  }
  return out;
}

test("family trainer trims unique noise surrounding a compact shared block", () => {
  // Each page wraps a 256 B shared snippet in unique 2 KiB prefixes/suffixes.
  // Edge-trimming must capture the shared snippet without dragging neighboring
  // single-page noise from non-padding pages into the dictionary.
  const shared = seededBytes(42, 256);
  const pages = Array.from({ length: 8 }, (_, i) => Buffer.concat([seededBytes(200 + i * 2, 2048), shared, seededBytes(300 + i * 2, 2048)]));
  const dict = trainFamilyDictionary(pages, 4096);
  assert.equal(dict.length, 4096);
  assert.ok(dict.includes(shared), "the compact 256 B shared block must sit intact in the dictionary");
  // Pages 1..7 unique bytes must never leak into the dictionary (page 0 pads the front).
  for (let i = 1; i < pages.length; i++) {
    assert.equal(dict.includes(pages[i].subarray(1900, 1964)), false, `page ${i} prefix noise leaked before shared block`);
    assert.equal(dict.includes(pages[i].subarray(2048 + 256 + 64, 2048 + 256 + 128)), false, `page ${i} suffix noise leaked after shared block`);
  }
});

test("family trainer coalesces a multi-kilobyte shared shell contiguously", () => {
  const shell = seededBytes(7, 3072);
  const pages = Array.from({ length: 10 }, (_, i) => Buffer.concat([seededBytes(500 + i, 4096), shell]));
  const dict = trainFamilyDictionary(pages, 6144);
  assert.equal(dict.length, 6144);
  // Multi-scale + interval coalescing keeps the entire 3 KiB shell contiguous at the tail.
  assert.ok(dict.includes(shell), "the 3 KiB shared shell should stay contiguous without 1 KiB seams");
  for (const page of pages) {
    const frame = zstdDictionaryFrame(page, dict);
    assert.ok(zstdDecompressSync(frame, { dictionary: dict }).equals(page));
  }
});

test("html-minify trims block-boundary whitespace, omits tfoot, decodes dagger entities, and keeps until-found", () => {
  assert.equal(minifyHtml("<div><h2>Title</h2> body</div>"), "<div><h2>Title</h2>body</div>");
  assert.equal(minifyHtml("<div>intro <p>next</p></div>"), "<div>intro<p>next</div>");
  assert.equal(minifyHtml("<details><summary>Open</summary> <p>Body</p></details>"), "<details><summary>Open</summary><p>Body</details>");
  assert.equal(minifyHtml("<table><tfoot><tr><td>Sum</td></tr></tfoot></table>"), "<table><tfoot><tr><td>Sum</table>");
  assert.equal(minifyHtml("<p>Note&dagger; and&Dagger;</p>"), "<p>Note† and‡");
  assert.equal(minifyHtml('<p hidden="until-found" id="huf-target">reveal</p>'), "<p hidden=until-found id=huf-target>reveal");
  // Inline siblings must NEVER lose their separating space.
  assert.equal(minifyHtml("<p><span>a</span> <span>b</span></p>"), "<p><span>a</span> <span>b</span>");
});

test("html-minify keeps the drawn space between text and an inline control", () => {
  assert.equal(minifyHtml("<p>Press <button>Go</button> to start</p>"), "<p>Press <button>Go</button> to start");
  assert.equal(minifyHtml("<p>Set <label>Name</label> first</p>"), "<p>Set <label>Name</label> first");
  assert.equal(minifyHtml("<p>Pick <select><option>a</option></select> pt</p>"), "<p>Pick <select><option>a</select> pt");
  assert.equal(minifyHtml("<div>before <dialog>x</dialog> after</div>"), "<div>before <dialog>x</dialog> after</div>");
});
