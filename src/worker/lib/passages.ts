// lib/passages.ts: which parts of which pages answer a question.
//
// /ask and search_site rank PAGES and describe each with a 220-character
// snippet, so an agent asking "where did he study" got a link and no answer.
// This returns passages of up to PASSAGE_CHARS quoted from the Markdown twins,
// beside the page ranking and without changing it. Every passage on the site
// competes, because the page ranking is sometimes wrong and the best passage
// of a wrong page is still wrong.
//
// The build does the reading (build.ts step 1i). It splits every twin and
// writes one file, /passages.pack: a JSON line naming each page and its
// passages' lengths, then every distinct word, sorted, with the passages that
// hold it, then the passages themselves. A query finds its words by binary
// search, scores them, and decodes only the bytes it quotes.
//
// Both choices are about a cold isolate's CPU, against a Workers Free limit of
// 10 ms. Splitting and searching the twins per request cost 6 to 8 ms on an M3
// Max (2026-12-15), most of it regexes over /garage/horizon.md's 265 KB. An
// index pointing into the twins still cost 2 to 5 ms, most of it reading the 3
// to 6 twins an answer quotes, so the text ships twice: here and in the twins.
import { STOPWORDS, queryTerms } from "./text.ts";

/** The longest passage, in UTF-16 code units. */
export const PASSAGE_CHARS = 1800;
/** How many passages an answer carries. */
export const PASSAGES_MAX = 6;
// A passage from the ranking's first page counts 40% more, from its second 20%,
// from its third 13%: enough to settle a near tie, too little to bury a better
// passage elsewhere.
const RANKED_PAGES = 3;
const RANK_WEIGHT = 0.4;

export type Passage = { url: string; text: string };
/** A page and the Markdown its passages are quoted from. */
export type PassageSource = { url: string; text: string };
type Range = [start: number, end: number];
/** The pack's first line. Every length is in bytes. */
type Header = { words: number; pages: { url: string; lengths: number[] }[] };

/** The part of a twin that is the page: no front matter, index preamble,
 *  footer links or source line, which every twin repeats. */
function bodyRange(text: string): Range {
  let start = 0;
  if (text.startsWith("---\n")) start = text.indexOf("\n---\n", 3) + 5;
  const preamble = /^\n*(?:>[^\n]*\n)+/.exec(text.slice(start, start + 1000));
  if (preamble?.[0].includes("> Site index:")) start += preamble[0].length;
  const tail = [text.lastIndexOf("\n← [aadhar.sh]"), text.lastIndexOf("\nSource: https://aadhar.sh")].filter((at) => at > start);
  return [start, Math.min(text.length, ...tail)];
}

/** `text`'s body without what every twin repeats. */
export const twinBody = (text: string): string => text.slice(...bodyRange(text)).trim();

/** Ranges of `text` holding consecutive paragraphs, each at most `max` long. A
 *  longer paragraph (a table, a list) breaks at its last line or word that fits. */
export function splitPassages(text: string, max = PASSAGE_CHARS): Range[] {
  const [from, to] = bodyRange(text);
  const out: Range[] = [];
  let held: Range | null = null;
  for (const match of text.slice(from, to).matchAll(/\S(?:[^\n]|\n(?!\s*\n))*/g)) {
    let start = from + match.index;
    const end = start + match[0].trimEnd().length;
    if (held && end - held[0] <= max) {
      held[1] = end;
      continue;
    }
    if (held) out.push(held);
    while (end - start > max) {
      const line = text.lastIndexOf("\n", start + max);
      const word = text.lastIndexOf(" ", start + max);
      const at = line > start + max / 2 ? line : word > start ? word : start + max;
      out.push([start, at]);
      start = at;
      while (start < end && /\s/.test(text[start])) start++;
    }
    held = start < end ? [start, end] : null;
  }
  if (held) out.push(held);
  return out;
}

/** /passages.pack for `sources`. Build time only. */
export function buildPassagePack(sources: readonly PassageSource[]): Uint8Array {
  const utf8 = new TextEncoder();
  const postings = new Map<string, Map<number, number>>();
  const bodies: Uint8Array[] = [];
  const pages = sources.map(({ url, text }) => ({
    url,
    lengths: splitPassages(text).map((range) => {
      const passage = text.slice(...range);
      for (const [word] of passage.toLowerCase().matchAll(/[\p{L}\p{N}]+/gu)) {
        // No query looks these up (stems() drops them), and they took 86 KB.
        if (STOPWORDS.has(word)) continue;
        const key = encodeURIComponent(word);
        let hits = postings.get(key);
        if (!hits) postings.set(key, (hits = new Map()));
        hits.set(bodies.length, (hits.get(bodies.length) ?? 0) + 1);
      }
      return bodies[bodies.push(utf8.encode(passage)) - 1].length;
    }),
  }));
  // Words are percent-encoded so this part is ASCII, which V8 decodes fastest
  // and holds at a byte a character. A line is "word id,count,id,count".
  const lines = [...postings].sort(([a], [b]) => (a < b ? -1 : 1)).map(([word, hits]) => `${word} ${[...hits].flat().join(",")}\n`);
  const words = utf8.encode(lines.join(""));
  const header: Header = { words: words.length, pages };
  const parts = [utf8.encode(`${JSON.stringify(header)}\n`), words, ...bodies];
  const pack = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let at = 0;
  for (const part of parts) {
    pack.set(part, at);
    at += part.length;
  }
  return pack;
}

export type PassageIndex = { passages: { url: string; range: Range }[]; words: string; bytes: Uint8Array };

/** The pack as a query reads it. Throws on one whose lengths don't cover it exactly. */
export function readPassagePack(bytes: Uint8Array): PassageIndex {
  const utf8 = new TextDecoder();
  const newline = bytes.indexOf(10);
  if (newline < 0) throw new Error("passage pack: no header line");
  const header: Header = JSON.parse(utf8.decode(bytes.subarray(0, newline)));
  let at = newline + 1 + header.words;
  const words = utf8.decode(bytes.subarray(newline + 1, at));
  const passages = header.pages.flatMap(({ url, lengths }) =>
    lengths.map((length) => {
      const range: Range = [at, at + length];
      at += length;
      return { url, range };
    }),
  );
  if (at !== bytes.length) throw new Error(`passage pack: lengths cover ${at} of ${bytes.length} bytes`);
  return { passages, words, bytes };
}

// A question's words as prefixes: "booking" and "booked" both look for "book".
// 40 rather than the ranking's 12, since the word that decides a long question
// is often its last. A query of nothing but stopwords has no passages.
function stems(query: string): string[] {
  return [...new Set(queryTerms(query, 40).terms.map((word) => (word.length > 4 ? word.replace(/(?:ing|ed|es|s)$/, "") : word)))];
}

// [id, count, id, count, ...] for every indexed word starting with `stem`. The
// lines are sorted, so a binary search lands on the first and the rest follow:
// about 15 probes, where indexOf would scan 450 KB for every word asked. One
// JSON.parse reads the postings, which a cold isolate does faster than a loop.
function postingsFor(words: string, stem: string): number[] {
  const probe = encodeURIComponent(stem);
  // Both bounds are always the start of a line, or the end of `words`.
  let low = 0;
  let high = words.length;
  while (low < high) {
    const line = words.lastIndexOf("\n", ((low + high) >> 1) - 1) + 1;
    if (words.slice(line, line + probe.length) < probe) low = words.indexOf("\n", line) + 1;
    else high = line;
  }
  const found: string[] = [];
  while (words.startsWith(probe, low)) {
    const end = words.indexOf("\n", low);
    found.push(words.slice(words.indexOf(" ", low) + 1, end));
    low = end + 1;
  }
  return JSON.parse(`[${found.join(",")}]`);
}

/**
 * The passages most likely to answer `query`, best first: BM25 over every
 * passage with its usual constants (k1 1.2, b 0.75). `ranked` is the page
 * ranking.
 */
export function pickPassages(query: string, { passages, words, bytes }: PassageIndex, ranked: readonly string[]): Passage[] {
  const scores = new Float64Array(passages.length);
  for (const stem of stems(query)) {
    const postings = postingsFor(words, stem);
    const hits = new Map<number, number>();
    for (let i = 0; i < postings.length; i += 2) hits.set(postings[i], (hits.get(postings[i]) ?? 0) + postings[i + 1]);
    const idf = Math.log(1 + (passages.length - hits.size + 0.5) / (hits.size + 0.5));
    for (const [id, n] of hits) {
      const [start, end] = passages[id].range;
      scores[id] += (idf * n * 2.2) / (n + 1.2 * (0.25 + (0.75 * (end - start)) / PASSAGE_CHARS));
    }
  }
  const trust = new Map(ranked.slice(0, RANKED_PAGES).map((url, i) => [url, 1 + RANK_WEIGHT / (i + 1)]));
  const best = passages
    .map((passage, id) => ({ ...passage, score: scores[id] * (trust.get(passage.url) ?? 1) }))
    .filter((passage) => passage.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, PASSAGES_MAX);

  const utf8 = new TextDecoder();
  return best.map(({ url, range }) => ({ url, text: utf8.decode(bytes.subarray(...range)) }));
}
