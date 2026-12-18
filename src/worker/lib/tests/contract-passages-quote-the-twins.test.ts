// ── passages are quoted from the Markdown twins (src/worker/lib/passages.ts) ─
// The build cuts every twin into passages and packs them with a word index; a
// query looks words up by binary search and decodes byte ranges. An off-by-one
// in either still answers, with the wrong words or half a character, so these
// check the lookup against a plain scan and the quotes against the source.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { PASSAGES_MAX, PASSAGE_CHARS, buildPassagePack, pickPassages, readPassagePack, splitPassages, twinBody } from "../passages.ts";
import { STOPWORDS } from "../text.ts";

const cut = (text: string, max?: number) => splitPassages(text, max).map((range) => text.slice(...range));
const pick = (query: string, sources: { url: string; text: string }[], ranked: string[] = []) =>
  pickPassages(query, readPassagePack(buildPassagePack(sources)), ranked);

const TWIN = `---
title: "Knots"
---

> Site index: https://aadhar.sh/llms.txt
> This is the Markdown twin of a page on aadhar.sh.

# Knots

> A quote the author wrote.

Body text.

← [aadhar.sh](https://aadhar.sh/) · [about](https://aadhar.sh/about)

Source: https://aadhar.sh/lwe/knots
`;

test("a passage leaves out what every twin repeats, and keeps the author's own quote", () => {
  assert.deepEqual(cut(TWIN), ["# Knots\n\n> A quote the author wrote.\n\nBody text."]);
  assert.equal(twinBody(TWIN), "# Knots\n\n> A quote the author wrote.\n\nBody text.");
  assert.deepEqual(cut("No furniture at all."), ["No furniture at all."]);
  assert.deepEqual(cut(""), []);
});

test("paragraphs join up to the limit and not one character past it", () => {
  assert.deepEqual(cut("aaaa\n\nbbbb", 10), ["aaaa\n\nbbbb"]);
  assert.deepEqual(cut("aaaa\n\nbbbbb", 10), ["aaaa", "bbbbb"]);
  // A long paragraph breaks at a line past the middle, else a word, else hard.
  assert.deepEqual(cut("one two\nthree four", 10), ["one two", "three four"]);
  assert.deepEqual(cut("one two three", 8), ["one two", "three"]);
  assert.deepEqual(cut("abcdefghij", 4), ["abcd", "efgh", "ij"]);
});

const PAGES = [
  { url: "/a", text: "Booking a coffee takes the Vigenère cipher 😀." },
  { url: "/b", text: "He booked nothing. café" },
  { url: "/c", text: "Unrelated prose about knots." },
];

test("a word finds its inflections, and a quote survives multi-byte text", () => {
  assert.deepEqual(
    pick("book", PAGES)
      .map((p) => p.url)
      .sort(),
    ["/a", "/b"],
  );
  assert.deepEqual(pick("vigenère", PAGES), [{ url: "/a", text: PAGES[0].text }]);
  assert.deepEqual(pick("cafés", PAGES), [{ url: "/b", text: PAGES[1].text }]);
  assert.deepEqual(pick("zzzz", PAGES), []);
  assert.deepEqual(pick("what is the", PAGES), [], "nothing but stopwords asks for nothing");
});

test("the page ranking settles a tie, and the answer is capped", () => {
  const twins = Array.from({ length: PASSAGES_MAX + 1 }, (_, i) => ({ url: `/p${i}`, text: "same words here" }));
  assert.equal(pick("words", twins).length, PASSAGES_MAX);
  assert.equal(pick("words", twins)[0].url, "/p0");
  assert.equal(pick("words", twins, ["/p5"])[0].url, "/p5");
});

test("a pack whose lengths do not cover it is refused", () => {
  const pack = buildPassagePack(PAGES);
  assert.equal(readPassagePack(pack).page.length, 3);
  assert.throws(() => readPassagePack(pack.subarray(0, -1)), { message: `passage pack: lengths cover ${pack.length} of ${pack.length - 1} bytes` });
  assert.throws(() => readPassagePack(new TextEncoder().encode("{}")), /no header line/);
});

const PACK = ".build/public/passages.pack";
// Looked for inside each test, since a relative path misses at the top level of
// a module in workerd (cloudflare/workerd#8786) and both would skip there.
const needsBuild = (t: TestContext) => !existsSync(PACK) && (t.skip("needs a build"), true);

test("every built passage is verbatim in the Markdown its page serves", (t) => {
  if (needsBuild(t)) return;
  const { urls, page, starts, bytes } = readPassagePack(readFileSync(PACK));
  const utf8 = new TextDecoder("utf-8", { fatal: true });
  const served = new Map<string, string>();
  for (let id = 0; id < page.length; id++) {
    const url = urls[page[id]];
    const file = url === "/" ? "/index.md" : url.endsWith(".md") ? url : url.startsWith("/writing/") ? `${url}.txt` : `${url}.md`;
    if (!served.has(url)) served.set(url, readFileSync(`.build/public${file}`, "utf8"));
    const text = utf8.decode(bytes.subarray(starts[id], starts[id + 1]));
    assert.ok(text.length > 0 && text.length <= PASSAGE_CHARS, `${url} has a passage of ${text.length} characters`);
    assert.ok(served.get(url)!.includes(text), `${url} quotes text its Markdown does not contain: ${text.slice(0, 80)}`);
  }
  assert.ok(served.size > 60, `only ${served.size} pages have passages`);
  for (const url of ["/", "/about", "/resume.md", "/garage/round-trip", "/writing/colophon"]) assert.ok(served.has(url), `${url} has no passages`);
});

test("the binary search finds what a scan of the built index finds", (t) => {
  if (needsBuild(t)) return;
  const index = readPassagePack(readFileSync(PACK));
  const lines = new TextDecoder()
    .decode(index.words)
    .trimEnd()
    .split("\n")
    .map((line) => line.split(" "));
  const holding = (word: string) =>
    new Set(lines.filter(([key]) => key.startsWith(encodeURIComponent(word))).flatMap(([, postings]) => postings.split(",").filter((_, i) => i % 2 === 0)));
  // The first and last word are where a binary search goes wrong.
  const sample = lines.filter((_, i) => i % 97 === 0 || i === lines.length - 1).map(([key]) => decodeURIComponent(key));
  let checked = 0;
  for (const word of sample) {
    // Four letters or fewer are looked up as they are, so the scan needs no stemmer.
    const probe = Array.from(word).slice(0, 4).join("");
    if (Array.from(probe).length < 2 || STOPWORDS.has(probe)) continue;
    const want = holding(probe).size;
    const got = pickPassages(probe, index, []).length;
    assert.equal(got, Math.min(want, PASSAGES_MAX), `${probe}: a scan finds ${want} passages`);
    checked++;
  }
  assert.ok(checked > 100, `only ${checked} words checked`);
});
