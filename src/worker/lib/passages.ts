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

/** Passage `id` is bytes `starts[id]` to `starts[id + 1]`, quoted from page
 *  `urls[page[id]]`. `words` is the sorted word index, ASCII. */
export type PassageIndex = { urls: string[]; page: Uint32Array; starts: Uint32Array; words: Uint8Array; bytes: Uint8Array };

const NEWLINE = 10;
const SPACE = 32;

/** The pack as a query reads it, as views into its bytes: only the header line
 *  is decoded. Decoding the 515 KB of words into a string and making an object
 *  per passage cost a cold /ask 0.78 ms of workerd CPU on an M3 Max; reading
 *  them in place costs 0.18 ms with the pick (2026-12-17). Throws on a pack
 *  whose lengths don't cover it exactly. */
export function readPassagePack(bytes: Uint8Array): PassageIndex {
  const newline = bytes.indexOf(NEWLINE);
  if (newline < 0) throw new Error("passage pack: no header line");
  const header: Header = JSON.parse(new TextDecoder().decode(bytes.subarray(0, newline)));
  const words = bytes.subarray(newline + 1, newline + 1 + header.words);
  const count = header.pages.reduce((sum, { lengths }) => sum + lengths.length, 0);
  const page = new Uint32Array(count);
  const starts = new Uint32Array(count + 1);
  let at = newline + 1 + header.words;
  let id = 0;
  header.pages.forEach(({ lengths }, index) => {
    for (const length of lengths) {
      page[id] = index;
      starts[id++] = at;
      at += length;
    }
  });
  starts[count] = at;
  if (at !== bytes.length) throw new Error(`passage pack: lengths cover ${at} of ${bytes.length} bytes`);
  return { urls: header.pages.map(({ url }) => url), page, starts, words, bytes };
}

// A question's words as prefixes: "booking" and "booked" both look for "book".
// 40 rather than the ranking's 12, since the word that decides a long question
// is often its last. A query of nothing but stopwords has no passages.
function stems(query: string): string[] {
  return [...new Set(queryTerms(query, 40).terms.map((word) => (word.length > 4 ? word.replace(/(?:ing|ed|es|s)$/, "") : word)))];
}

// How the line at `at` compares with `probe` over probe's length, as the
// strings would: a line that ends first sorts first.
function compareAt(words: Uint8Array, at: number, probe: Uint8Array): number {
  for (let i = 0; i < probe.length; i++) {
    if (at + i >= words.length) return -1;
    if (words[at + i] !== probe[i]) return words[at + i] - probe[i];
  }
  return 0;
}

// [id, count, id, count, ...] for every indexed word starting with `stem`. The
// lines are sorted, so a binary search lands on the first and the rest follow:
// about 15 probes, where a scan would read 515 KB for every word asked. One
// JSON.parse reads the postings, which a cold isolate does faster than a loop.
function postingsFor(words: Uint8Array, stem: string): number[] {
  const probe = new TextEncoder().encode(encodeURIComponent(stem));
  // Both bounds are always the start of a line, or the end of `words`.
  let low = 0;
  let high = words.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    // A typed array reads a negative fromIndex from the end, where a string reads 0.
    const line = middle === 0 ? 0 : words.lastIndexOf(NEWLINE, middle - 1) + 1;
    if (compareAt(words, line, probe) < 0) low = words.indexOf(NEWLINE, line) + 1;
    else high = line;
  }
  const ascii = new TextDecoder();
  const found: string[] = [];
  while (low < words.length && compareAt(words, low, probe) === 0) {
    const end = words.indexOf(NEWLINE, low);
    found.push(ascii.decode(words.subarray(words.indexOf(SPACE, low) + 1, end)));
    low = end + 1;
  }
  return JSON.parse(`[${found.join(",")}]`);
}

/**
 * The passages most likely to answer `query`, best first: BM25 over every
 * passage with its usual constants (k1 1.2, b 0.75). `ranked` is the page
 * ranking.
 */
export function pickPassages(query: string, { urls, page, starts, words, bytes }: PassageIndex, ranked: readonly string[]): Passage[] {
  const count = page.length;
  const scores = new Float64Array(count);
  for (const stem of stems(query)) {
    const postings = postingsFor(words, stem);
    const hits = new Map<number, number>();
    for (let i = 0; i < postings.length; i += 2) hits.set(postings[i], (hits.get(postings[i]) ?? 0) + postings[i + 1]);
    const idf = Math.log(1 + (count - hits.size + 0.5) / (hits.size + 0.5));
    for (const [id, n] of hits) {
      scores[id] += (idf * n * 2.2) / (n + 1.2 * (0.25 + (0.75 * (starts[id + 1] - starts[id])) / PASSAGE_CHARS));
    }
  }
  const trust = new Map(ranked.slice(0, RANKED_PAGES).map((url, i) => [url, 1 + RANK_WEIGHT / (i + 1)]));
  const scored: { id: number; score: number }[] = [];
  for (let id = 0; id < count; id++) {
    if (scores[id] > 0) scored.push({ id, score: scores[id] * (trust.get(urls[page[id]]) ?? 1) });
  }
  const best = scored.sort((a, b) => b.score - a.score).slice(0, PASSAGES_MAX);

  const utf8 = new TextDecoder();
  return best.map(({ id }) => ({ url: urls[page[id]], text: utf8.decode(bytes.subarray(starts[id], starts[id + 1])) }));
}
