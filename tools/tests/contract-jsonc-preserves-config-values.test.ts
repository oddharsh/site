import { test } from "node:test";
import assert from "node:assert/strict";
import { parseJsonc } from "../lib/jsonc.ts";

test("JSONC keeps strings literal while removing comments and trailing commas", () => {
  const values = [
    ",]",
    ",}",
    "a, \t]",
    "https://aadhar.sh/",
    "/* literal */ // literal",
    'escaped " quote,] and backslash \\',
    "*/30 * * * *",
    "line\nfeed",
    "雪",
    "",
  ];
  for (const value of values) {
    const literal = JSON.stringify(value);
    assert.deepEqual(parseJsonc(`{/* lead */${literal}: [${literal},/* tail */],}`), { [value]: [value] });
  }
  assert.deepEqual(parseJsonc('// CR line\r{"n": -1.25e+2, "a": [true, false, null,],}// EOF'), { n: -125, a: [true, false, null] });
  assert.deepEqual(parseJsonc("[1,/* comma survives comment removal */2,// CRLF\r\n3,]"), [1, 2, 3]);
  for (const value of [null, true, false, 0, -4, "", [], {}]) {
    assert.deepEqual(parseJsonc(`/* before */${JSON.stringify(value)}/* after */`), value);
  }
});

test("JSONC rejects malformed input instead of repairing tokens", () => {
  for (const source of [
    "[1/* split */2]",
    "[1// split\n2]",
    "t/* split */rue",
    "{}/* unterminated",
    "{}/*/",
    "/*",
    '{"x": 1,/* unterminated}',
    "[1,,]",
    "[,]",
    "{,}",
    '{"x":,}',
    '{"x": 1,,}',
    '{"x": 1 "y": 2}',
    '{"x": "unterminated}',
    '{"x": "raw\nnewline"}',
    String.raw`{"x": "bad\q"}`,
    '{"x": "tail\\',
    "undefined",
    "NaN",
    "01",
    "+1",
    "1 2",
    "",
  ])
    assert.throws(() => parseJsonc(source), SyntaxError, source);
});
