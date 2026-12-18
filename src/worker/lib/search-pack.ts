// lib/search-pack.ts — /search-index.json repacked so a cold search decodes
// only the bodies it returns, and finds body matches in a word index.
//
// The index is 749 KB and 686 KB of that is page body text. The ranking used
// to regex-test every body for every query term, so the first search in an
// isolate decoded all of it (1.5 ms) and scanned all of it (0.8 ms) to return
// 20 snippets. The pack keeps the bodies as UTF-8 bytes, decoded one record at
// a time when something reads `record.text`, and answers "which bodies contain
// this term" from a list of the words the bodies hold.
//
// That answer is exact, so the ranking can't tell the pack from the JSON:
//
// - A query term is a run of letters and digits (lib/text.ts `terms`), so any
//   place it matches a body lies inside one maximal run of letters and digits,
//   which is one word here.
// - search.ts matches a term with a non-unicode /i regex. That compares UTF-16
//   code units after the spec's Canonicalize, which is not toLowerCase: it
//   leaves `ſ` and `K` (U+212A) alone and folds `ͅ` (U+0345) into `Ι`. canon()
//   below is that function, applied to the words and to the term alike.
//
// So "term matches body" is "canon(term) occurs in a canonical word of that
// body". The pack lists each distinct canonical word once, with a bitmask of
// the pages that hold it, and a lookup ORs the masks of every word containing
// the term.
//
// Measured 2026-12-18 on the production index (69 records): searchSiteRanked
// from an unread asset Response to ranked rows with snippets, one fresh Node
// process per sample, wall time, median of 31, limit 20 then 50. "agents" 5.14
// to 4.87 ms and 5.22 to 4.91; "fuji film simulation" 6.67 to 5.75 and 6.43 to
// 5.61; "what does he think about rust" 5.80 to 5.52 and 5.98 to 5.46. A
// caller that returns most pages still decodes most bodies, and /ask's Clef
// path reads a snippet for every page.
//
// build.ts step 1i writes the pack beside search-index.json, which stays as it
// is: /ask publishes that file, and outside readers parse it. search.ts falls
// back to the JSON wherever no pack exists (`bun run dev`, the contract
// fixtures) or the pack won't unpack.
//
// Layout. Every section starts on a 4-byte boundary, and the u32 sections are
// read as Uint32Array views, so they're in the platform's byte order. The
// build and the Worker both run little-endian; MAGIC reads wrong otherwise,
// and the pack is refused.
//
//   u32 × 5   MAGIC, header bytes, vocabulary bytes, word count, record count
//   header    UTF-8 JSON of the index, each `text` replaced by its UTF-8 length
//   vocab     UTF-8 of every canonical word, each followed by "\n"
//   starts    u32 × (words + 1), where each word starts in the decoded vocab
//   pages     u32 × words × ceil(records / 32), a bitmask of records per word
//   bodies    UTF-8 bodies, back to back
import type { SearchRecord } from "../search.ts";

// What tools/generate-search-index.ts writes.
export type SearchIndexFile = { version: number; generatedAt: string; records: SearchRecord[] };

/** An unpacked index, and the records whose body matches a query term. */
export type SearchPack = { index: SearchIndexFile; bodiesMatching: (term: string) => (record: number) => boolean };

const MAGIC = 0x6b706953; // "Sipk" as little-endian bytes
const WORD = /[^\p{L}\p{N}]+/u;

/** A string as a non-unicode /i regex compares it: ES Canonicalize per UTF-16
 *  code unit (ECMA-262, "Runtime Semantics: Canonicalize"). */
export function canon(text: string): string {
  let out = "";
  for (let i = 0; i < text.length; i++) {
    const unit = text[i];
    const upper = unit.toUpperCase();
    out += upper.length !== 1 || (unit.charCodeAt(0) >= 128 && upper.charCodeAt(0) < 128) ? unit : upper;
  }
  return out;
}

const pad4 = (n: number) => (n + 3) & ~3;

/** The pack for `index`. */
export function packSearchIndex(index: SearchIndexFile): Uint8Array<ArrayBuffer> {
  const encoder = new TextEncoder();
  const stride = Math.ceil(index.records.length / 32);
  const ids = new Map<string, number>();
  const pages: number[] = [];
  const bodies = index.records.map((record, at) => {
    // A word shorter than two code units can't hold a term, which has two or more.
    for (const word of canon(record.text).split(WORD)) {
      if (word.length < 2) continue;
      let id = ids.get(word);
      if (id === undefined) {
        id = ids.size;
        ids.set(word, id);
        for (let k = 0; k < stride; k++) pages.push(0);
      }
      pages[id * stride + (at >> 5)] |= 1 << (at & 31);
    }
    return encoder.encode(record.text);
  });
  const header = encoder.encode(JSON.stringify({ ...index, records: index.records.map((record, at) => ({ ...record, text: bodies[at].length })) }));
  const words = [...ids.keys()];
  const vocab = encoder.encode(words.map((word) => `${word}\n`).join(""));
  const starts = new Uint32Array(words.length + 1);
  for (let i = 0; i < words.length; i++) starts[i + 1] = starts[i] + words[i].length + 1;
  const bodyBytes = bodies.reduce((sum, body) => sum + body.length, 0);
  const pack = new Uint8Array(20 + pad4(header.length) + pad4(vocab.length) + starts.byteLength + pages.length * 4 + bodyBytes);
  new Uint32Array(pack.buffer, 0, 5).set([MAGIC, header.length, vocab.length, words.length, index.records.length]);
  let at = 20;
  pack.set(header, at);
  at += pad4(header.length);
  pack.set(vocab, at);
  at += pad4(vocab.length);
  pack.set(new Uint8Array(starts.buffer), at);
  at += starts.byteLength;
  pack.set(new Uint8Array(Uint32Array.from(pages).buffer), at);
  at += pages.length * 4;
  for (const body of bodies) {
    pack.set(body, at);
    at += body.length;
  }
  return pack;
}

/** The index a pack holds, field for field and in key order what
 *  JSON.parse(search-index.json) gives. Each `text` is decoded the first time
 *  it's read. Throws on a pack whose sections don't account for its bytes. */
export function unpackSearchIndex(buffer: ArrayBuffer): SearchPack {
  if (buffer.byteLength < 20) throw new Error(`search pack: ${buffer.byteLength} bytes is shorter than its counts`);
  const [magic, headerBytes, vocabBytes, wordCount, recordCount] = new Uint32Array(buffer, 0, 5);
  if (magic !== MAGIC) throw new Error("search pack: wrong magic number");
  // ignoreBOM keeps a body's leading U+FEFF, which the JSON keeps too.
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  const bytes = new Uint8Array(buffer);
  let at = 20;
  const index = JSON.parse(decoder.decode(bytes.subarray(at, at + headerBytes)));
  if (!index || !Array.isArray(index.records) || index.records.length !== recordCount) {
    throw new Error("search pack: header has no records, or not as many as counted");
  }
  at += pad4(headerBytes);
  const vocab = decoder.decode(bytes.subarray(at, at + vocabBytes));
  at += pad4(vocabBytes);
  const stride = Math.ceil(recordCount / 32);
  if (at + (wordCount + 1 + wordCount * stride) * 4 > buffer.byteLength) throw new Error("search pack: word tables run past the end");
  const starts = new Uint32Array(buffer, at, wordCount + 1);
  at += starts.byteLength;
  const pages = new Uint32Array(buffer, at, wordCount * stride);
  at += pages.byteLength;
  if (starts[wordCount] !== vocab.length) throw new Error(`search pack: word starts cover ${starts[wordCount]} of ${vocab.length} vocabulary characters`);

  index.records = index.records.map((header) => {
    const length = header?.text;
    if (!Number.isInteger(length) || length < 0) throw new Error(`search pack: ${header?.url} has no body length`);
    const body = bytes.subarray(at, at + length);
    at += length;
    // Same keys in the same order as the JSON, with `text` an enumerable
    // getter that decodes once and then holds the string.
    const record = {};
    for (const key of Object.keys(header)) {
      if (key !== "text") record[key] = header[key];
      else
        Object.defineProperty(record, "text", {
          enumerable: true,
          configurable: true,
          get() {
            const text = decoder.decode(body);
            Object.defineProperty(this, "text", { value: text, enumerable: true, configurable: true, writable: true });
            return text;
          },
        });
    }
    return record;
  });
  if (at !== buffer.byteLength) throw new Error(`search pack: lengths cover ${at} of ${buffer.byteLength} bytes`);

  // A word's id from a position in the vocabulary: the last start at or before it.
  const wordAt = (position: number) => {
    let low = 0;
    let high = wordCount - 1;
    while (low < high) {
      const mid = (low + high + 1) >> 1;
      if (starts[mid] <= position) low = mid;
      else high = mid - 1;
    }
    return low;
  };
  const bodiesMatching = (term: string) => {
    const needle = canon(term);
    const mask = new Uint32Array(stride);
    // A term holds no "\n", so a hit never spans two words.
    let last = -1;
    for (let hit = needle ? vocab.indexOf(needle) : -1; hit !== -1; hit = vocab.indexOf(needle, hit + 1)) {
      const id = wordAt(hit);
      if (id === last) continue;
      last = id;
      for (let k = 0; k < stride; k++) mask[k] |= pages[id * stride + k];
    }
    return (record: number) => ((mask[record >> 5] >>> (record & 31)) & 1) === 1;
  };
  return { index, bodiesMatching };
}
