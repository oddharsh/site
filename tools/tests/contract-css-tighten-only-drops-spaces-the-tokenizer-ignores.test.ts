// ── css tighten only drops spaces the tokenizer ignores ─────────────────────
//
// tightenCss (tools/lib/css-parse.ts) deletes the spaces Lightning CSS prints
// beside `,` and `/` and after `)` or `%` in declaration values. The literal
// cases pin what it removes and, beside each, a near neighbour it must keep:
// calc()'s spaces around + and -, an at-rule prelude, a custom property, a
// string, a url(), and a space between two dimensions.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { assert, test } from "./contract-shared.ts";
import { parseCss, tightenCss } from "../lib/css-parse.ts";

test("removes spaces beside delimiters and after ) or %", () => {
  assert.equal(tightenCss(".a{box-shadow:inset 1px 1px 0 var(--b), inset -1px 0 red}"), ".a{box-shadow:inset 1px 1px 0 var(--b),inset -1px 0 red}");
  assert.equal(
    tightenCss(".a{background:linear-gradient(135deg, var(--k) 0 50%, #f90 50% 100%)}"),
    ".a{background:linear-gradient(135deg,var(--k)0 50%,#f90 50%100%)}",
  );
  assert.equal(tightenCss(".a{color:oklch(from var(--k) l c h / .35);font:12px / 1.2 x}"), ".a{color:oklch(from var(--k)l c h/.35);font:12px/1.2 x}");
  assert.equal(tightenCss("@keyframes k{0%{opacity:0}to{transform:translate(1px, 2px)}}"), "@keyframes k{0%{opacity:0}to{transform:translate(1px,2px)}}");
});

test("keeps the spaces that carry meaning", () => {
  assert.equal(tightenCss(".a{margin:1px 2px}"), ".a{margin:1px 2px}");
  assert.equal(tightenCss(".a{width:calc(var(--x) - 2px);height:calc(50% + 1px)}"), ".a{width:calc(var(--x) - 2px);height:calc(50% + 1px)}");
  assert.equal(tightenCss("@supports (color:oklch(0% 0 0)) and (x:y){.a{top:0}}"), "@supports (color:oklch(0% 0 0)) and (x:y){.a{top:0}}");
  assert.equal(tightenCss(".a{--list:a, b}"), ".a{--list:a, b}");
  assert.equal(tightenCss('.a{content:"a, b ) c"}'), '.a{content:"a, b ) c"}');
  assert.equal(tightenCss(".a{background:url(a , b.png) no-repeat}"), ".a{background:url(a , b.png)no-repeat}");
  assert.equal(tightenCss(':is(.a) .b{content:"} , {"}'), ':is(.a) .b{content:"} , {"}');
});

// The capture lives where the dependency-doctor ledger says to make it; with
// none, the built stylesheets stand in.
const STYLES = ".build/public";
const needs = !existsSync(`${STYLES}/luna.src.css`) && "needs a build";

test("every built stylesheet, tightened, still parses as the build requires", { skip: needs }, () => {
  const twins = readdirSync(STYLES).filter((name) => name.endsWith(".src.css"));
  assert.ok(twins.length >= 5, `found ${twins.length} stylesheet twins`);
  let saved = 0;
  for (const twin of twins) {
    const source = readFileSync(`${STYLES}/${twin}`, "utf8");
    const loose = parseCss(twin, source, { minify: false });
    const tight = parseCss(twin, source, { minify: true });
    // parseCss runs tightenCss on minified output; parsing that again must not
    // warn or lose a tolerated selector.
    parseCss(`${twin} (tightened)`, tight);
    saved += loose.length - tight.length;
  }
  assert.ok(saved > 0, "tightening changed nothing on any stylesheet");
});
