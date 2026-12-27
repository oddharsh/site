// alt.json is COMMITTED, in the shape Python's json.dump(indent=0,
// sort_keys=True) wrote until 2026-09-15. gen-alt-text.ts has to reproduce the
// committed file byte for byte, or the first captioned photo diffs 258 lines it
// did not touch.
import { ROOT, assert, readFile, test } from "./contract-shared.ts";
import { clean, serializeAlt } from "../photos/gen-alt-text.ts";

test("serializeAlt reproduces the committed alt.json byte for byte", async () => {
  const raw = await readFile(new URL("public/images/alt.json", ROOT), "utf8");
  const parsed = JSON.parse(raw);
  assert.ok(Object.keys(parsed).length >= 100, "the fixture is the real file, so a collapse here is a real loss");
  assert.equal(serializeAlt(parsed), raw);
  // Controls: the shape is load-bearing in three places a naive JSON.stringify
  // gets wrong. Keys sort by code point, entries sit one per line with no
  // indent, and there is no trailing newline.
  assert.equal(serializeAlt({ b: "2", a: "1" }), '{\n"a": "1",\n"b": "2"\n}');
  assert.equal(serializeAlt({}), "{\n\n}");
  assert.notEqual(serializeAlt({ a: "1" }), JSON.stringify({ a: "1" }, null, 1));
});

test("clean() is the worker's post-processing, regex for regex", async () => {
  // The script and cf-garage's ?mode=alt branch each carry the strip; the
  // comment in both says keep them in sync, and this is the check that does.
  const script = await readFile(new URL("tools/photos/gen-alt-text.ts", ROOT), "utf8");
  const worker = await readFile(new URL("cf-garage/src/index.ts", ROOT), "utf8");
  const strip = /\.replace\((\/\^\(an\? \|the \)\?\(image\|photo\|photograph\|picture\) \(of\|shows\|depicts\|captures\)\\s\*\/i), ""\)/;
  const a = script.match(strip),
    b = worker.match(strip);
  assert.ok(a && b, "both files must carry the strip regex in the same literal form");
  assert.equal(a[1], b[1]);
  assert.equal(clean("  an image of a bus seat with   a button "), "A bus seat with a button");
  assert.equal(clean("The photo shows two cars"), "Two cars");
  assert.equal(clean("picture depicts a dog"), "A dog");
  assert.equal(clean(""), "");
});
