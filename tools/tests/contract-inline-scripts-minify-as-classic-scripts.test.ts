// ── an inline <script> is minified as the classic script a browser runs ─────
//
// A browser runs an inline <script> without type=module as a sloppy classic
// script, where Annex B hoists a function declared inside a block to the
// enclosing function. Oxc picks the source type from the filename, and the
// build's inline label (`public/lwe/fuse.html inline <script>`) has no
// extension, so until 2026-11-27 Oxc parsed every inline script as a strict
// module. There the block function is block-scoped, the mangler handed its name
// to an outer var, and in the browser the hoisted function overwrote that var:
// /lwe/fuse's "flash this build" threw `e.appendChild is not a function`
// (gotcha 121).
import { readFileSync } from "node:fs";
import { minifyJs } from "spokeshave/shave";
import { assert, test } from "./contract-shared.ts";

// /lwe/fuse's two demos, cut down: `bank` is read later by a closure from the first
// block, and the second block declares a function inside a block (Annex B).
const FUSE_DEMOS = `(function () {
  var log = [];
  var bank = { kind: "bank" };
  var click;
  if (bank) {
    function draw() { log.push("draw " + bank.kind); }
    click = function () { draw(); };
  }
  var imgs = { kind: "imgs" };
  if (imgs) {
    function set(v) { log.push("set " + v); }
    set(imgs.kind);
  }
  click();
  result = log.join(", ");
})();`;

test("a block function in a classic inline script is refused by shave rather than mis-mangled", () => {
  assert.throws(() => minifyJs(FUSE_DEMOS, { module: false }), /block function in a script/);
});

test("a top-level var stays a global in a classic inline script, and module: true still makes it private", () => {
  // In a classic script a top-level var is a property of window that a later
  // script can read, so it must stay. In a module it is private and unread,
  // and dropping it is right: the same source tells the two parses apart.
  assert.equal(minifyJs("var shared = 1;", { module: false }), "var shared=1;");
  assert.equal(minifyJs("var shared = 1;", { module: true }), "");
});

test("an inline type=module script parses as a module and handles static imports", () => {
  const out = minifyJs('import { init } from "/dotfiles.js"; init();', { module: true });
  assert.match(out, /^import\{init(?: as (\w+))?\}from"\/dotfiles\.js";\w+\(\);?$/);
});

test("build.ts minifies inline scripts through shave, parsed as the tag's type says", () => {
  const build = readFileSync(new URL("../build/context.ts", import.meta.url), "utf8");
  assert.match(build, /import \{ minifyHtml as shaveHtml, minifyJs as shaveJs, shaveVersion \} from "spokeshave\/shave"/);
  assert.match(build, /const isModule = scriptType\(token\) === "module";/);
  assert.match(build, /cache\.memo\(INLINE_JS, \[String\(isModule\), body\]/);
  assert.match(build, /shaveJs\(body, \{ module: isModule \}\)/);
});
