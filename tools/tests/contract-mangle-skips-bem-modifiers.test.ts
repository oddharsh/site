// ── step 5c leaves a BEM modifier's `--` alone (gotcha 135) ──────────────────
// `.tab--active` is a class, and its `--active` is glued to `tab`. Before the
// token boundary, `.tab--active:hover` read to DEFINITION as `--active:`, so
// planNames gave `--active` a short name and applyMangle rewrote the class to
// `.tab--b`, which no `class="tab--active"` in the markup matches. Found by the
// Rust port's literal cases on 2026-12-07; none of the 192 names in the real
// map was glued that day, so it never shipped.
import { assert, test } from "./contract-shared.ts";
import { applyMangle, definitionsIn, planNames, pruneUnread } from "../lib/mangle-custom-properties.ts";

const css = (rel: string) => rel.endsWith(".css");

test("a BEM selector defines nothing, and a real declaration still does", () => {
  assert.deepEqual(definitionsIn(".tab--active:hover{x:1}"), []);
  assert.deepEqual(definitionsIn(":root{--active:1}"), ["--active"]);
  assert.deepEqual(definitionsIn('<b style="--active:1">'), ["--active"]);
});

test("prune, plan and rename leave a BEM class as it was", () => {
  const { files } = pruneUnread(new Map([["a.css", ".tab--active:hover{x:1}:root{--real:1}.p{color:var(--real)}"]]), css);
  const map = planNames(files);
  assert.deepEqual([...map], [["--real", "--a"]]);
  assert.equal(applyMangle(files.get("a.css")!, map), ".tab--active:hover{x:1}:root{--a:1}.p{color:var(--a)}");
});

test("a property that shares a BEM modifier's name renames only the property", () => {
  const text = ':root{--active:1}.p{color:var(--active)}.tab--active{x:1}<b class="tab--active">';
  const map = planNames(new Map([["a.css", text]]));
  assert.deepEqual([...map], [["--active", "--a"]]);
  assert.equal(applyMangle(text, map), ':root{--a:1}.p{color:var(--a)}.tab--active{x:1}<b class="tab--active">');
});
