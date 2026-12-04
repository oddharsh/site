import { runInThisContext } from "node:vm";
// ── a /*min*/ literal round-trips any escape, in and out ────────────────────
// build.ts step 5 read a template literal's source text as its value at both
// ends of the splice until 2026-10-09 (e46a02e6): Lightning CSS got `\n` as an
// escaped "n", and its `\/` came back cooked to "/". The engine is the oracle
// here, as in contract-min-css-literals-survive-the-splice. Two properties:
// the minifier sees the literal's runtime value for any generated source text,
// and the spliced literal evaluates to whatever the minifier wrote.
import { assert, test } from "./contract-shared.ts";
import { rng } from "../lib/sim-world.ts";
import type { Rng } from "../lib/sim-world.ts";
import { spliceMinLiterals } from "../lib/css-literal.ts";

const evaluate = (literal: string) => runInThisContext(`(${literal})`) as string;

// Raw source pieces a template literal can hold, each escape class included.
const RAW = [
  "a",
  ".x{color:red}",
  "\\n",
  "\\t",
  "\\\\",
  "\\`",
  "\\$",
  "\\{",
  "\\/",
  "\\:",
  "\\x41",
  "\\u00e9",
  "\\u{1F600}",
  "\\0",
  "\\\n",
  "\r\n",
  "\r",
  '"',
  "'",
  "$",
  "{",
];
// Characters a minifier's output can hold that a template literal can't carry bare.
const CSS = ["a", "\\", "`", "${", "$", "{", "\r", "\n", "/", '"', "é", "😀", "\\2014", "\\/run"];

const run = (r: Rng, pieces: string[], max: number) => {
  let s = "";
  for (let k = r.int(1, max); k > 0; k--) s += r.pick(pieces);
  return s;
};

test("the minifier sees the value the engine reads, for any source text", () => {
  const seed = 0xe46a02e6;
  const r = rng(seed);
  for (let n = 0; n < 3000; n++) {
    // "${" only ever arrives escaped, since an interpolated literal is refused.
    const raw = run(r, RAW, 12).replace(/\$\{/g, "$\\{");
    const literal = "`/*min*/" + raw + "`";
    const seen: string[] = [];
    const { out } = spliceMinLiterals("fixture.ts", `export const css = ${literal};\n`, (css) => (seen.push(css), css));
    const value = evaluate(literal);
    assert.equal(seen[0], value, `seed ${seed}, case ${n}: the minifier saw ${JSON.stringify(seen[0])} for ${JSON.stringify(raw)}`);
    assert.equal(evaluate(out.slice("export const css = ".length, -2)), value.replace(/\n+$/, ""), `seed ${seed}, case ${n}: ${JSON.stringify(raw)}`);
  }
});

test("the spliced literal evaluates to exactly what the minifier wrote", () => {
  const seed = 0x1282;
  const r = rng(seed);
  for (let n = 0; n < 3000; n++) {
    const written = run(r, CSS, 10);
    const { out } = spliceMinLiterals("fixture.ts", "export const css = `/*min*/.a{}`;\n", () => written);
    assert.equal(evaluate(out.slice("export const css = ".length, -2)), written.replace(/\n+$/, ""), `seed ${seed}, case ${n}: ${JSON.stringify(written)}`);
  }
});

test("terminal.ts's opening newline reaches the minifier as a newline", () => {
  const seen: string[] = [];
  spliceMinLiterals("terminal.ts", "`/*min*/\\n.tool-out { margin: 0 }`", (css) => (seen.push(css), css));
  assert.equal(seen[0], "/*min*/\n.tool-out { margin: 0 }");
});
