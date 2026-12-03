// ── endpoint discovery takes the first real endpoint, past any decoy ───────
// a1700d5e (2026-07-29): run against webmention.rocks, the sender took three
// of its planted decoys. rel="not-webmention" matched /\bwebmention\b/ because
// "-" is a word boundary (test 12), a rel=webmention inside <!-- --> counted
// (test 13), and a bare <link rel="webmention"> with no href ended the search
// before the real <a> further down (test 20). The suite's 23 pages are frozen
// in contract-webmention-outbound; this generates pages that mix those decoys
// in any order ahead of one real endpoint, in any of the spellings a real
// page uses.
import { assert, test } from "../../../tools/tests/contract-shared.ts";
import { rng } from "../../../tools/lib/sim-world.ts";
import { findEndpointIn } from "../webmention-send.ts";

type Rng = ReturnType<typeof rng>;
const base = "https://mari.example/notes/post";
const flipCase = (r: Rng, s: string) =>
  s
    .split("")
    .map((c) => (r.int(0, 1) ? c.toUpperCase() : c))
    .join("");
const quote = (r: Rng, v: string) => (/\s/.test(v) || !v ? r.pick([`"${v}"`, `'${v}'`]) : r.pick([`"${v}"`, `'${v}'`, v]));

// rel values that hold the token, and ones that only contain the letters.
const realRel = (r: Rng) => r.pick(["webmention", "WebMention", "me webmention", "webmention nofollow", " webmention "]);
const FAKE_RELS = ["not-webmention", "webmention-x", "webmentions", "x-webmention", "pingback", "webmention.io"];

function tag(r: Rng, rel: string, href: string | null) {
  const name = r.pick(["link", "a"]);
  const attrs = [`rel=${quote(r, rel)}`];
  if (href !== null) attrs.splice(r.int(0, 1), 0, `href=${quote(r, href)}`);
  return `<${flipCase(r, name)} ${attrs.join(" ")}>${name === "a" ? "endpoint</a>" : ""}`;
}

function decoy(r: Rng) {
  switch (r.int(0, 2)) {
    case 0:
      return tag(r, r.pick(FAKE_RELS), "https://decoy.example/wm");
    case 1:
      return `<!-- ${tag(r, realRel(r), "https://decoy.example/commented")} -->`;
    default:
      return tag(r, realRel(r), null);
  }
}

test("findEndpointIn returns the first real endpoint, past any mix of decoys", () => {
  const seed = 0xa1700d5e;
  const r = rng(seed);
  for (let n = 0; n < 3000; n++) {
    const parts: string[] = [];
    for (let k = r.int(0, 4); k > 0; k--) parts.push(decoy(r));
    const has = r.int(0, 4) > 0;
    const href = r.pick(["https://wm.example/endpoint", "/webmention", "endpoint?x=1", "https://wm.example/e?a=1&b=2", ""]);
    if (has) parts.push(tag(r, realRel(r), href));
    // What follows the real one can't change the answer: discovery stops there.
    const later = r.int(0, 1) === 1;
    if (later) parts.push(tag(r, realRel(r), "https://later.example/wm"));
    const html = `<html><head><title>t</title></head><body><p>post</p>${parts.join("\n")}</body></html>`;
    const want = has ? new URL(href, base).toString() : later ? "https://later.example/wm" : null;
    assert.equal(findEndpointIn(html, null, base), want, `seed ${seed}, case ${n}:\n${html}`);
  }
});

test("the three decoys webmention.rocks caught", () => {
  const real = '<a rel="webmention" href="https://wm.example/real">e</a>';
  assert.equal(findEndpointIn(`<link rel="not-webmention" href="https://decoy.example/12">${real}`, null, base), "https://wm.example/real");
  assert.equal(findEndpointIn(`<!-- <link rel="webmention" href="https://decoy.example/13"> -->${real}`, null, base), "https://wm.example/real");
  assert.equal(findEndpointIn(`<link rel="webmention">${real}`, null, base), "https://wm.example/real");
  assert.equal(findEndpointIn('<link rel="webmention" href="">', null, base), base);
});
