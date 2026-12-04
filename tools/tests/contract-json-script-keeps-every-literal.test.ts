// ── a JSON script loses whitespace and nothing else, for any body ──────────
// minifyJsonScript serialized through JSON.parse + JSON.stringify until
// 2026-09-22 (ce3ba2d5), which renumbers any literal a double can't hold:
// 9007199254740993 shipped as 9007199254740992. The property: for a generated
// body written with arbitrary whitespace and arbitrary number spellings, the
// output is the same tokens with the whitespace gone, and a second pass
// changes nothing.
import { assert, test } from "./contract-shared.ts";
import { rng } from "../lib/sim-world.ts";
import type { Rng } from "../lib/sim-world.ts";
import { minifyJsonScript } from "../lib/json-script.ts";

// Literals a double reads back differently, beside ones it keeps.
const NUMBERS = [
  "0",
  "-0",
  "1",
  "2.50",
  "1e3",
  "1E+3",
  "-4.0e-2",
  "9007199254740993",
  "123456789012345678901234567890",
  "0.1000000000000000055511151231257827",
];
const STRINGS = ["", "a", "two  spaces", "tab\\tand\\nnewline", "</script>", "<!-- x", 'quote \\" inside', "雪"];
const SPACE = ["", " ", "\n", "\t", "\r\n  "];

// One JSON body, as [minified text, text with whitespace sprinkled between tokens].
function value(r: Rng, depth: number): [string, string] {
  const ws = () => r.pick(SPACE);
  const kind = depth > 3 ? r.int(0, 2) : r.int(0, 4);
  if (kind === 0) {
    const n = r.pick(NUMBERS);
    return [n, n];
  }
  if (kind === 1) {
    const s = `"${r.pick(STRINGS)}"`;
    return [s, s];
  }
  if (kind === 2) {
    const k = r.pick(["true", "false", "null"]);
    return [k, k];
  }
  const items = Array.from({ length: r.int(0, 4) }, (_, i) => {
    const [tight, loose] = value(r, depth + 1);
    if (kind === 3) return [tight, ws() + loose + ws()];
    const key = `"k${i}${r.pick(["", "/", "<"])}"`;
    return [`${key}:${tight}`, ws() + key + ws() + ":" + ws() + loose + ws()];
  });
  const [open, close] = kind === 3 ? ["[", "]"] : ["{", "}"];
  return [open + items.map((x) => x[0]).join(",") + close, open + items.map((x) => x[1]).join(",") + (items.length ? "" : ws()) + close];
}

// What the pass promises: the minified tokens, with the two sequences that can
// end a script element escaped.
const scriptSafe = (json: string) => json.replace(/<\//g, "<\\/").replace(/<!--/g, "\\u003c!--");

test("any body comes out as its own tokens without the whitespace, and a second pass changes nothing", () => {
  const seed = 0xce3ba2d5;
  const r = rng(seed);
  for (let n = 0; n < 3000; n++) {
    const [tight, loose] = value(r, 0);
    const body = r.pick(SPACE) + loose + r.pick(SPACE);
    const label = `seed ${seed}, case ${n}`;
    const out = minifyJsonScript(label, body);
    assert.equal(out, scriptSafe(tight), `${label}: ${JSON.stringify(body)}`);
    assert.equal(minifyJsonScript(label, out), out, `${label}: a second pass moved ${JSON.stringify(out)}`);
  }
});

test("2^53 + 1 ships as it was written", () => {
  assert.equal(minifyJsonScript("pinned", '{ "id": 9007199254740993 }'), '{"id":9007199254740993}');
});
