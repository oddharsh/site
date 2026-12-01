// ── a footnote's id is the text the tokenizer reads from its body ───────────
// 91fc3551 (2026-11-30): footnotes.ts's plainText removed only tags with a
// closing `>`, so the tokenizer's reading of `A.<i</li>` (the text "A." and one
// tag) disagreed with the check's ("A.<i"), and a footnote whose id was right
// failed. This generates <li> bodies of words and inline markup, some ending in
// a tag that never closes, and asserts footnoteProblems accepts the id that
// matches the rendered text and names the one that doesn't.
//
// Words never hold a bare `<`. The tokenizer reads `1 < 2` as text and
// plainText reads `< 2` as a tag to the end (2026-12-01); the fix didn't claim
// that shape, and no footnote here writes one.
import { assert, test } from "./contract-shared.ts";
import { rng } from "../lib/sim-world.ts";
import { footnoteProblems } from "../lib/footnotes.ts";

type Rng = ReturnType<typeof rng>;
const WORDS = ["The", "note", "as", "a", "sentence.", "Measured", "2026-11-21,", "in", "Chrome", "café", "x→y", "(aside)"];
const INLINE = ["<i>", "</i>", "<b>", "</b>", '<a href="/writing/in-flux">', "</a>", "<br>", '<span class="u">', "</span>", "<code>", "</code>"];
const UNCLOSED = ["<i", "<b", '<span class="x"', "<a href=/x"];

function note(r: Rng) {
  const words: string[] = [];
  let body = "";
  for (let k = r.int(1, 8); k > 0; k--) {
    const w = r.pick(WORDS);
    words.push(w);
    body +=
      (words.length === 1 ? r.pick(["", " "]) : r.pick([" ", "  ", "\n  "])) +
      (r.int(0, 2) === 0 ? r.pick(INLINE) : "") +
      w +
      (r.int(0, 3) === 0 ? r.pick(INLINE) : "");
  }
  if (r.int(0, 2) === 0) body += r.pick(UNCLOSED);
  return { text: words.join(" "), body };
}

const pageWith = (notes: { id: string; body: string }[]) =>
  "<article><p>" +
  notes.map((n, i) => `claim<a class="note-ref" href="#${n.id}">${i + 1}</a>`).join(" ") +
  '</p><ol class="footnotes">' +
  notes.map((n) => `<li id="${n.id}">${n.body}</li>`).join("") +
  "</ol></article>";

test("footnoteProblems accepts the id the tokenizer reads, and names a wrong one", () => {
  const seed = 0xf0071e5;
  const r = rng(seed);
  for (let n = 0; n < 2000; n++) {
    const notes = Array.from({ length: r.int(1, 3) }, () => note(r));
    const label = `seed ${seed}, case ${n}`;
    const page = pageWith(notes.map((x) => ({ id: x.text, body: x.body })));
    assert.deepEqual(footnoteProblems(page), [], `${label}:\n${page}`);
    const wrong = r.int(0, notes.length - 1);
    const broken = pageWith(notes.map((x, i) => ({ id: i === wrong ? x.text + " extra" : x.text, body: x.body })));
    assert.ok(
      footnoteProblems(broken).some((p) => p.startsWith(`footnote ${wrong + 1}'s id doesn't match its text`)),
      `${label}: a wrong id on note ${wrong + 1} went unnamed:\n${broken}`,
    );
  }
});

test("the body 91fc3551 was written for", () => {
  assert.deepEqual(footnoteProblems(pageWith([{ id: "A.", body: "A.<i" }])), []);
});
