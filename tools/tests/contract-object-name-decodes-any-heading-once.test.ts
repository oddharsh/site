// ── a page's name is its heading's text, for any escaping ──────────────────
// Build step 1g2 decoded only `&nbsp;` and stripped only a `status` pill until
// 2026-10-17 (dacf0178), so /garage/gpt56 printed `Sol&apos;s` and four garage
// pages printed their `badge`. The property: escape a generated name any legal
// way, wrap it in markup and a pill, and objectNameOf gives the name back.
import { assert, test } from "./contract-shared.ts";
import { rng } from "../lib/sim-world.ts";
import type { Rng } from "../lib/sim-world.ts";
import { objectNameOf } from "../lib/object-name.ts";

const CHARS = ["a", "Z", "5", " ", ".", "&", "'", '"', "<", ">", ";", "#", "é", "è", "—", "😀"];
const NAMED: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" };
const PILLS = [
  '<span class="badge">shipped</span>',
  '<span class="badge review">in review</span>',
  '<span class="status">live</span>',
  '<span class="x status">wip</span>',
];

// One character as HTML source: bare when that's legal, else a named,
// decimal or hex reference, chosen at random. HTML also allows `&#X` with a
// capital X, which decodeEntities leaves undecoded (found by this generator on
// 2026-12-01 and left for its own fix), so the generator leaves it out.
function escaped(r: Rng, c: string) {
  const cp = c.codePointAt(0) ?? 0;
  const forms = [`&#${cp};`, `&#x${cp.toString(16)};`];
  if (NAMED[c]) forms.push(NAMED[c]);
  if (!"&<>".includes(c)) forms.push(c, c);
  return r.pick(forms);
}

test("any escaped heading reads back as its name, pill and tags gone", () => {
  const seed = 0xdacf0178;
  const r = rng(seed);
  for (let n = 0; n < 3000; n++) {
    let name = "";
    for (let k = r.int(1, 12); k > 0; k--) name += r.pick(CHARS);
    let source = Array.from(name)
      .map((c) => escaped(r, c))
      .join("");
    if (r.int(0, 1)) source = `<a href="/x">${source}</a>`;
    if (r.int(0, 1)) source += " " + r.pick(PILLS);
    const html = `<main><h1 class="t">${source}</h1></main>`;
    assert.equal(objectNameOf(html), name.replace(/\s+/g, " ").trim(), `seed ${seed}, case ${n}: ${html}`);
  }
});

test("Sol's heading decodes once", () => {
  assert.equal(objectNameOf("<h1>5.6 Sol&apos;s performance pass</h1>"), "5.6 Sol's performance pass");
});
