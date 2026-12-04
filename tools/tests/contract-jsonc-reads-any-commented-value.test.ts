// ── parseJsonc reads back any value, however it is commented ────────────────
// The reader before b25e4c80 (2026-09-09) stripped trailing commas with one
// regex over the whole text, strings included, so a config value holding ",]"
// lost its comma. The property: for a generated value, its JSON text with
// comments, whitespace and trailing commas sprinkled between tokens parses to
// the same value, and the strings carry the characters JSONC syntax uses.
import { assert, test } from "./contract-shared.ts";
import { rng } from "../lib/sim-world.ts";
import type { Rng } from "../lib/sim-world.ts";
import { parseJsonc } from "../lib/jsonc.ts";

const ALPHABET = ["a", ",", "]", "}", "/", "*", "/*", "*/", "//", '"', "\\", " ", "\n", "雪"];
const GAPS = ["", " ", "\n", "/* c */", "/**/", "// line\n", "/* , ] } // */", '// "quote\r\n'];

function text(r: Rng) {
  let s = "";
  for (let k = r.int(0, 6); k > 0; k--) s += r.pick(ALPHABET);
  return s;
}

function value(r: Rng, depth: number): unknown {
  const kind = depth > 2 ? r.int(0, 2) : r.int(0, 4);
  if (kind === 0) return text(r);
  if (kind === 1) return r.pick([0, -1.5, 1e21, true, false, null]);
  if (kind === 2) return r.int(0, 1000);
  if (kind === 3) return Array.from({ length: r.int(0, 3) }, () => value(r, depth + 1));
  return Object.fromEntries(Array.from({ length: r.int(0, 3) }, (_, i) => [`${text(r)}${i}`, value(r, depth + 1)]));
}

// The value's JSON text, with a JSONC gap around every token and an optional
// trailing comma before each non-empty close.
function commented(r: Rng, v: unknown): string {
  const gap = () => r.pick(GAPS);
  const comma = (n: number) => (n > 0 && r.int(0, 1) ? "," + gap() : "");
  if (Array.isArray(v)) return "[" + gap() + v.map((x) => commented(r, x)).join("," + gap()) + comma(v.length) + gap() + "]";
  if (v !== null && typeof v === "object") {
    const entries = Object.entries(v);
    return (
      "{" + gap() + entries.map(([k, x]) => JSON.stringify(k) + gap() + ":" + gap() + commented(r, x)).join("," + gap()) + comma(entries.length) + gap() + "}"
    );
  }
  return JSON.stringify(v) + gap();
}

test("a commented value parses back to itself", () => {
  const seed = 0xb25e4c80;
  const r = rng(seed);
  for (let n = 0; n < 3000; n++) {
    const v = value(r, 0);
    const source = r.pick(GAPS) + commented(r, v);
    assert.deepEqual(parseJsonc(source), v, `seed ${seed}, case ${n}: ${JSON.stringify(source)}`);
  }
});

test("a string that spells a trailing comma keeps it", () => {
  assert.deepEqual(parseJsonc('{"vars": {"LITERAL": ",]"},}'), { vars: { LITERAL: ",]" } });
});
