// ── twin:bench derives its twins from the pinned radio twin ─────────────────
// tools/twin-bench.ts reads bytes, pixels and keyboard for twins that
// tools/lib/twin-fixtures.ts builds from tools/fixtures/twins/filter-radio.html.
// On 2026-11-28 those derived twins reproduced /garage/html-over-js's bytes to
// the byte (sibling 2,081 B, sibling in a fieldset 2,098 B of page brotli).
// These pin their shape, so an edit to a pinned fixture or to a builder that
// changes what gets measured shows up here first.
import { readFileSync } from "node:fs";
import { assert, test } from "./contract-shared.ts";
import { inFieldset, repeatJsRows, repeatRows, siblingOf, slowed, slowedChange, withRule } from "../lib/twin-fixtures.ts";

const fixture = (name: string) => readFileSync(new URL(`../fixtures/twins/${name}`, import.meta.url), "utf8");
const radio = fixture("filter-radio.html");
const groups = JSON.parse(fixture("model.json")).groups;

test("the sibling twin moves all 8 radios out of their labels", () => {
  const sibling = siblingOf(radio, groups);
  assert.equal((sibling.match(/<input type="radio" name="hf" id="hf-/g) ?? []).length, 8);
  assert.equal((sibling.match(/<label><input/g) ?? []).length, 0);
  assert.equal((sibling.match(/<label for="hf-/g) ?? []).length, 8);
  assert.equal(sibling.length, 10563);
});

test("the radio twin itself keeps its radios inside their labels", () => {
  assert.equal((radio.match(/<label><input type="radio" name="hf"/g) ?? []).length, 8);
});

test("the fieldset twin wraps the whole demo in one fieldset", () => {
  const fs = inFieldset(siblingOf(radio, groups));
  assert.equal((fs.match(/<fieldset/g) ?? []).length, 1);
  assert.ok(fs.includes('<fieldset class="hf-demo"><legend>filter the flags</legend>'));
  assert.ok(fs.includes('<span class="hf-filters">'));
  assert.equal(fs.length, 10714);
});

test("repeating the body 3 times gives 57 body rows under the 1 header row", () => {
  assert.equal((radio.match(/<tr/g) ?? []).length, 20);
  assert.equal((repeatRows(radio, 3).match(/<tr/g) ?? []).length, 58);
});

test("the JS twin is unchanged at 1 copy and builds its copies in script at 250", () => {
  const js = fixture("filter-js.html");
  assert.equal(repeatJsRows(js, 1), js);
  assert.ok(repeatJsRows(js, 250).includes("FLAGS = Array.from({ length: 250 }"));
});

test("the work control puts a 20 ms busy-wait in the tabs click handler", () => {
  assert.ok(slowed(fixture("tabs-js.html"), 20).includes("while(performance.now()-t0<20);"));
});

test("the change control puts the same busy-wait on the radio twin's change, once, before </body>", () => {
  const radio = fixture("tabs-radio.html");
  const slow = slowedChange(radio, 20);
  assert.equal(slow.split('document.addEventListener("change"').length, 2);
  assert.ok(slow.endsWith("while(performance.now()-t0<20);},true)</script></body></html>\n"));
  assert.equal(radio.includes('addEventListener("change"'), false);
});

test("a builder whose anchor is missing throws, and one with its anchor doesn't", () => {
  assert.throws(() => withRule("<p>no head</p>", "cv", "x{}"), /head close: 0 matches, not 1/);
  assert.equal(withRule("<head></head>", "cv", "x{}"), '<head><style id="cv">x{}</style></head>');
  assert.throws(() => inFieldset("<p>no demo</p>"), /demo opening: 0 matches, not 1/);
});
