// lib/search-index-bin.ts — compact binary inverted index for /search, /ask,
// and MCP search_site.
//
// search-index.json is ~750 KB of JSON whose parse + body scan cost 9-13.5 ms
// of cold-isolate CPU (EPYC 7763). Almost all of those bytes are full article
// bodies that a query never returns — it only scores them and cuts a 220-char
// snippet from the top matches.
//
// This format keeps the bodies as a raw UTF-8 byte blob that is NEVER decoded
// at load time:
//   - Header (8 u32s): magic "ASIB", version, docCount, tokenCount, byte lengths
//   - Aligned u32 tables (zero-copy views): doc table, token starts, postings offsets
//   - Meta UTF-8 string (url + title + description for all docs, ~14 KB)
//   - Token blob UTF-8 string ("\0" + sorted distinct tokens joined by "\0", ~73 KB)
//   - Delta/varint postings stream (per-token doc deltas, field bitmasks, and
//     exact first-body UTF-16 char + UTF-8 byte offsets; decoded only on hit)
//   - Raw UTF-8 body blob (zero-copy Uint8Array; only ~250-byte snippet windows
//     are decoded for returned results)
//
// Exact parity with substring search: every query term from lib/text.ts is a
// pure [\p{L}\p{N}]+ run (no punctuation or whitespace), so field.includes(term)
// holds iff some token tok in field satisfies tok.includes(term), and the
// earliest match in body is min(firstCharPos(doc, tok) + tok.indexOf(term)).

import type { SearchRecord } from "../search.ts";
import { compareCodepoints } from "./text.ts";

export const SEARCH_INDEX_BIN_MAGIC = 0x42495341; // "ASIB" little-endian
export const SEARCH_INDEX_BIN_VERSION = 1;

const HEADER_U32S = 8;
const DOC_STRIDE = 7;

const KIND_TO_CODE: Record<SearchRecord["kind"], number> = {
  page: 0,
  writing: 1,
  document: 2,
  utility: 3,
};
const CODE_TO_KIND: readonly SearchRecord["kind"][] = ["page", "writing", "document", "utility"];

const FIELD_TITLE = 1;
const FIELD_DESC = 2;
const FIELD_BODY = 4;

const ENCODER = new TextEncoder();
const DECODER = new TextDecoder();

export type SearchIndexDoc = {
  url: string;
  title: string;
  description: string;
  kind: SearchRecord["kind"];
  bodyByteOffset: number;
  bodyByteLen: number;
  bodyCharLen: number;
};

export type SearchIndexBin = {
  docs: SearchIndexDoc[];
  tokenBlob: string;
  tokStarts: Uint32Array;
  postOffsets: Uint32Array;
  postings: Uint8Array;
  bodyBlob: Uint8Array;
};

export type RankedSearchHit = {
  url: string;
  title: string;
  description: string;
  kind: SearchRecord["kind"];
  text: string;
  score: number;
  snippet: string;
};

export type CorpusSearchHit = {
  url: string;
  title: string;
  description: string;
  kind: SearchRecord["kind"];
  text: string;
  snippet: string;
};

function writeVarint(out: number[], value: number) {
  let v = value >>> 0;
  while (v >= 0x80) {
    out.push((v & 0x7f) | 0x80);
    v >>>= 7;
  }
  out.push(v);
}

// Compute the UTF-8 byte length of text.slice(from, to), matching TextEncoder.
function utf8BytesBetween(text: string, from: number, to: number): number {
  let bytes = 0;
  for (let i = from; i < to; i++) {
    const code = text.charCodeAt(i);
    if (code < 0x80) {
      bytes += 1;
    } else if (code < 0x800) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < to) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        i += 1;
        continue;
      }
      bytes += 3;
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

type DocPosting = {
  docId: number;
  mask: number;
  firstBodyChar: number;
  firstBodyByte: number;
};

const TOKEN_RE = /[\p{L}\p{N}]+/gu;

export function encodeSearchIndexBin(records: readonly SearchRecord[]): Uint8Array<ArrayBuffer> {
  const docCount = records.length;
  const metaStrings: string[] = [];
  const docTable = new Uint32Array(docCount * DOC_STRIDE);
  const bodyChunks: Uint8Array[] = [];
  let totalBodyBytes = 0;

  // Map token -> list of DocPosting (appended in ascending docId order).
  const postingsByToken = new Map<string, DocPosting[]>();

  for (let docId = 0; docId < docCount; docId++) {
    const rec = records[docId];
    const url = String(rec.url || "");
    const title = String(rec.title || "");
    const description = String(rec.description || "");
    const text = String(rec.text || "");
    const bodyBytes = text ? ENCODER.encode(text) : new Uint8Array(0);

    metaStrings.push(url, title, description);
    const base = docId * DOC_STRIDE;
    docTable[base] = url.length;
    docTable[base + 1] = title.length;
    docTable[base + 2] = description.length;
    docTable[base + 3] = KIND_TO_CODE[rec.kind] ?? 0;
    docTable[base + 4] = totalBodyBytes;
    docTable[base + 5] = bodyBytes.length;
    docTable[base + 6] = text.length;

    if (bodyBytes.length) bodyChunks.push(bodyBytes);
    totalBodyBytes += bodyBytes.length;

    // Collect per-doc token masks and first body offsets.
    const docTokens = new Map<string, DocPosting>();
    const markSimple = (raw: string, bit: number) => {
      if (!raw) return;
      const lower = raw.toLowerCase();
      TOKEN_RE.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = TOKEN_RE.exec(lower)) !== null) {
        const tok = m[0];
        let entry = docTokens.get(tok);
        if (!entry) {
          entry = { docId, mask: 0, firstBodyChar: 0, firstBodyByte: 0 };
          docTokens.set(tok, entry);
        }
        entry.mask |= bit;
      }
    };

    markSimple(title, FIELD_TITLE);
    markSimple(description, FIELD_DESC);

    if (text) {
      const lower = text.toLowerCase();
      TOKEN_RE.lastIndex = 0;
      let lastChar = 0;
      let lastByte = 0;
      let m: RegExpExecArray | null;
      while ((m = TOKEN_RE.exec(lower)) !== null) {
        const tok = m[0];
        let entry = docTokens.get(tok);
        if (!entry) {
          entry = { docId, mask: 0, firstBodyChar: 0, firstBodyByte: 0 };
          docTokens.set(tok, entry);
        }
        if (!(entry.mask & FIELD_BODY)) {
          const charPos = m.index;
          const clampedPos = Math.min(charPos, text.length);
          if (clampedPos > lastChar) {
            lastByte += utf8BytesBetween(text, lastChar, clampedPos);
            lastChar = clampedPos;
          }
          entry.mask |= FIELD_BODY;
          entry.firstBodyChar = charPos;
          entry.firstBodyByte = lastByte;
        }
      }
    }

    for (const [tok, entry] of docTokens) {
      let list = postingsByToken.get(tok);
      if (!list) {
        list = [];
        postingsByToken.set(tok, list);
      }
      list.push(entry);
    }
  }

  const tokens = [...postingsByToken.keys()].sort(compareCodepoints);
  const tokenCount = tokens.length;

  const tokStarts = new Uint32Array(tokenCount + 1);
  let tokCursor = 1; // leading "\0"
  for (let i = 0; i < tokenCount; i++) {
    tokStarts[i] = tokCursor;
    tokCursor += tokens[i].length + 1; // token + trailing "\0"
  }
  tokStarts[tokenCount] = tokCursor;

  const tokenBlobStr = tokenCount ? `\0${tokens.join("\0")}\0` : "\0";
  const tokenBlobBytes = ENCODER.encode(tokenBlobStr);
  const metaStringBytes = ENCODER.encode(metaStrings.join(""));

  const postOffsets = new Uint32Array(tokenCount + 1);
  const postingsBuf: number[] = [];
  for (let i = 0; i < tokenCount; i++) {
    postOffsets[i] = postingsBuf.length;
    const list = postingsByToken.get(tokens[i])!;
    let prevDoc = 0;
    for (let j = 0; j < list.length; j++) {
      const p = list[j];
      const delta = p.docId - prevDoc;
      prevDoc = p.docId;
      writeVarint(postingsBuf, (delta << 3) | p.mask);
      if (p.mask & FIELD_BODY) {
        writeVarint(postingsBuf, p.firstBodyChar);
        // UTF-8 byte offset is always >= UTF-16 code unit offset when
        // lower.length === text.length; clamp to 0 defensively.
        writeVarint(postingsBuf, Math.max(0, p.firstBodyByte - p.firstBodyChar));
      }
    }
  }
  postOffsets[tokenCount] = postingsBuf.length;
  const postingsBytes = new Uint8Array(postingsBuf);

  const u32Count = HEADER_U32S + docTable.length + tokStarts.length + postOffsets.length;
  const totalBytes = u32Count * 4 + metaStringBytes.length + tokenBlobBytes.length + postingsBytes.length + totalBodyBytes;
  const out = new Uint8Array(totalBytes);
  const u32 = new Uint32Array(out.buffer, 0, u32Count);

  u32[0] = SEARCH_INDEX_BIN_MAGIC;
  u32[1] = SEARCH_INDEX_BIN_VERSION;
  u32[2] = docCount;
  u32[3] = tokenCount;
  u32[4] = metaStringBytes.length;
  u32[5] = tokenBlobBytes.length;
  u32[6] = postingsBytes.length;
  u32[7] = totalBodyBytes;

  let atU32 = HEADER_U32S;
  u32.set(docTable, atU32);
  atU32 += docTable.length;
  u32.set(tokStarts, atU32);
  atU32 += tokStarts.length;
  u32.set(postOffsets, atU32);
  atU32 += postOffsets.length;

  let atByte = atU32 * 4;
  out.set(metaStringBytes, atByte);
  atByte += metaStringBytes.length;
  out.set(tokenBlobBytes, atByte);
  atByte += tokenBlobBytes.length;
  out.set(postingsBytes, atByte);
  atByte += postingsBytes.length;
  for (const chunk of bodyChunks) {
    out.set(chunk, atByte);
    atByte += chunk.length;
  }

  return out;
}

export function isSearchIndexBin(buffer: ArrayBuffer): boolean {
  if (buffer.byteLength < HEADER_U32S * 4) return false;
  const head = new Uint32Array(buffer, 0, 2);
  return head[0] === SEARCH_INDEX_BIN_MAGIC && head[1] === SEARCH_INDEX_BIN_VERSION;
}

export function decodeSearchIndexBin(buffer: ArrayBuffer): SearchIndexBin {
  if (!isSearchIndexBin(buffer)) throw new Error("search-index.bin: invalid header");
  const u32 = new Uint32Array(buffer, 0, buffer.byteLength >>> 2);
  const docCount = u32[2];
  const tokenCount = u32[3];
  const metaByteLen = u32[4];
  const tokenByteLen = u32[5];
  const postingsByteLen = u32[6];
  const bodyByteLen = u32[7];

  let atU32 = HEADER_U32S;
  const docTable = u32.subarray(atU32, (atU32 += docCount * DOC_STRIDE));
  const tokStarts = u32.subarray(atU32, (atU32 += tokenCount + 1));
  const postOffsets = u32.subarray(atU32, (atU32 += tokenCount + 1));

  let atByte = atU32 * 4;
  const metaText = DECODER.decode(new Uint8Array(buffer, atByte, metaByteLen));
  atByte += metaByteLen;
  const tokenBlob = DECODER.decode(new Uint8Array(buffer, atByte, tokenByteLen));
  atByte += tokenByteLen;
  const postings = new Uint8Array(buffer, atByte, postingsByteLen);
  atByte += postingsByteLen;
  const bodyBlob = new Uint8Array(buffer, atByte, bodyByteLen);

  const docs = new Array<SearchIndexDoc>(docCount);
  let cursor = 0;
  for (let i = 0; i < docCount; i++) {
    const base = i * DOC_STRIDE;
    const urlLen = docTable[base];
    const titleLen = docTable[base + 1];
    const descLen = docTable[base + 2];
    const url = metaText.slice(cursor, (cursor += urlLen));
    const title = metaText.slice(cursor, (cursor += titleLen));
    const description = metaText.slice(cursor, (cursor += descLen));
    docs[i] = {
      url,
      title,
      description,
      kind: CODE_TO_KIND[docTable[base + 3]] ?? "page",
      bodyByteOffset: docTable[base + 4],
      bodyByteLen: docTable[base + 5],
      bodyCharLen: docTable[base + 6],
    };
  }

  return { docs, tokenBlob, tokStarts, postOffsets, postings, bodyBlob };
}

// Find the token index t such that tokStarts[t] <= pos < tokStarts[t + 1].
function tokenIndexAt(tokStarts: Uint32Array, tokenCount: number, pos: number): number {
  let lo = 0;
  let hi = tokenCount - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >>> 1;
    if (tokStarts[mid] <= pos) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

// Walk forward `units` UTF-16 code units in a UTF-8 buffer starting at `pos`.
// Returns { bytePos, overshoot } where overshoot is 1 if a 4-byte UTF-8
// sequence was crossed by 1 UTF-16 unit (landing on a low surrogate).
function walkForwardUtf8(bytes: Uint8Array, pos: number, end: number, units: number): { bytePos: number; overshoot: number } {
  let rem = units;
  while (rem > 0 && pos < end) {
    const b = bytes[pos];
    if (b < 0x80) {
      pos += 1;
      rem -= 1;
    } else if (b < 0xe0) {
      pos += 2;
      rem -= 1;
    } else if (b < 0xf0) {
      pos += 3;
      rem -= 1;
    } else {
      pos += 4;
      rem -= 2;
    }
  }
  return { bytePos: pos, overshoot: rem < 0 ? -rem : 0 };
}

// Walk backward `units` UTF-16 code units in a UTF-8 buffer starting at `pos`.
// Returns { bytePos, leadSkip } where leadSkip is 1 if we stepped 1 extra
// UTF-16 unit past the target to stay on a valid UTF-8 codepoint boundary.
function walkBackwardUtf8(bytes: Uint8Array, pos: number, start: number, units: number): { bytePos: number; leadSkip: number } {
  let rem = units;
  while (rem > 0 && pos > start) {
    pos -= 1;
    while (pos > start && (bytes[pos] & 0xc0) === 0x80) pos -= 1;
    const b = bytes[pos];
    rem -= b >= 0xf0 ? 2 : 1;
  }
  return { bytePos: pos, leadSkip: rem < 0 ? -rem : 0 };
}

// Extract the exact 220-char snippet for a doc, decoding only the ~250-byte
// UTF-8 window around `start = Math.max(0, first - 70)`.
function extractBodySnippet(bodyBlob: Uint8Array, doc: SearchIndexDoc, firstChar: number, anchorChar: number, anchorByte: number): string {
  if (doc.bodyByteLen === 0) return "";
  const bodyStart = doc.bodyByteOffset;
  const bodyEnd = bodyStart + doc.bodyByteLen;
  const start = Math.max(0, firstChar - 70);

  let startByte: number;
  let leadSkip = 0;

  if (start === 0) {
    startByte = bodyStart;
  } else {
    const delta = start - anchorChar;
    if (delta === 0) {
      startByte = bodyStart + anchorByte;
    } else if (delta < 0) {
      const walked = walkBackwardUtf8(bodyBlob, bodyStart + anchorByte, bodyStart, -delta);
      startByte = walked.bytePos;
      leadSkip = walked.leadSkip;
    } else {
      const walked = walkForwardUtf8(bodyBlob, bodyStart + anchorByte, bodyEnd, delta);
      if (walked.overshoot > 0) {
        // Stepped over a 4-byte sequence so target landed on its low surrogate;
        // back up 4 bytes to include the full sequence and skip its high surrogate.
        startByte = walked.bytePos - 4;
        leadSkip = 1;
      } else {
        startByte = walked.bytePos;
      }
    }
  }

  const endWalk = walkForwardUtf8(bodyBlob, startByte, bodyEnd, 220 + leadSkip);
  let slice = DECODER.decode(bodyBlob.subarray(startByte, endWalk.bytePos));
  if (leadSkip || endWalk.overshoot) slice = slice.slice(leadSkip, leadSkip + 220);

  return (start ? "…" : "") + slice.replace(/\s+/g, " ").trim() + (start + 220 < doc.bodyCharLen ? "…" : "");
}

function extractDescriptionSnippet(description: string, queryTerms: string[]): string {
  if (!description) return "";
  const lower = description.toLowerCase();
  let first = -1;
  for (let i = 0; i < queryTerms.length; i++) {
    const idx = lower.indexOf(queryTerms[i]);
    if (idx >= 0 && (first < 0 || idx < first)) first = idx;
  }
  const pos = first >= 0 ? first : 0;
  const start = Math.max(0, pos - 70);
  return (
    (start ? "…" : "") +
    description
      .slice(start, start + 220)
      .replace(/\s+/g, " ")
      .trim() +
    (start + 220 < description.length ? "…" : "")
  );
}

// Score all docs and track the earliest body match position per doc.
function scanBinTerms(index: SearchIndexBin, queryTerms: string[]) {
  const { docs, tokenBlob, tokStarts, postOffsets, postings } = index;
  const docCount = docs.length;
  const tokenCount = tokStarts.length - 1;

  const scores = new Uint16Array(docCount);
  const termMask = new Uint8Array(docCount);
  const bestChar = new Uint32Array(docCount);
  const anchorChar = new Uint32Array(docCount);
  const anchorByte = new Uint32Array(docCount);
  bestChar.fill(0xffffffff);

  for (let q = 0; q < queryTerms.length; q++) {
    const term = queryTerms[q];
    if (!term) continue;
    termMask.fill(0);

    let from = 1;
    let pos: number;
    while ((pos = tokenBlob.indexOf(term, from)) !== -1) {
      const tokId = tokenIndexAt(tokStarts, tokenCount, pos);
      const offsetInTok = pos - tokStarts[tokId];
      // Skip past the rest of this token so each matching token is visited once
      // at its earliest occurrence of `term`.
      from = tokStarts[tokId + 1];

      let p = postOffsets[tokId];
      const pEnd = postOffsets[tokId + 1];
      let docId = 0;
      while (p < pEnd) {
        // Inline varint read for header = (docDelta << 3) | mask.
        let header = postings[p++];
        if (header >= 0x80) {
          header &= 0x7f;
          let shift = 7;
          let b: number;
          do {
            b = postings[p++];
            header |= (b & 0x7f) << shift;
            shift += 7;
          } while (b >= 0x80);
        }
        docId += header >>> 3;
        const mask = header & 7;
        termMask[docId] |= mask;

        if (mask & FIELD_BODY) {
          let firstChar = postings[p++];
          if (firstChar >= 0x80) {
            firstChar &= 0x7f;
            let shift = 7;
            let b: number;
            do {
              b = postings[p++];
              firstChar |= (b & 0x7f) << shift;
              shift += 7;
            } while (b >= 0x80);
          }
          let byteDelta = postings[p++];
          if (byteDelta >= 0x80) {
            byteDelta &= 0x7f;
            let shift = 7;
            let b: number;
            do {
              b = postings[p++];
              byteDelta |= (b & 0x7f) << shift;
              shift += 7;
            } while (b >= 0x80);
          }
          const matchChar = firstChar + offsetInTok;
          if (matchChar < bestChar[docId]) {
            bestChar[docId] = matchChar;
            anchorChar[docId] = firstChar;
            anchorByte[docId] = firstChar + byteDelta;
          }
        }
      }
    }

    for (let d = 0; d < docCount; d++) {
      const m = termMask[d];
      if (!m) continue;
      if (m & FIELD_TITLE) scores[d] += 8;
      if (m & FIELD_DESC) scores[d] += 4;
      if (m & FIELD_BODY) scores[d] += 1;
    }
  }

  return { scores, bestChar, anchorChar, anchorByte };
}

function docSnippet(index: SearchIndexBin, docId: number, queryTerms: string[], bestChar: Uint32Array, anchorChar: Uint32Array, anchorByte: Uint32Array) {
  const doc = index.docs[docId];
  if (doc.bodyByteLen === 0) return extractDescriptionSnippet(doc.description, queryTerms);
  const first = bestChar[docId];
  if (first === 0xffffffff) return extractBodySnippet(index.bodyBlob, doc, 0, 0, 0);
  return extractBodySnippet(index.bodyBlob, doc, first, anchorChar[docId], anchorByte[docId]);
}

export function searchBinRanked(index: SearchIndexBin, queryTerms: string[], max: number): { total: number; results: RankedSearchHit[] } {
  const { scores, bestChar, anchorChar, anchorByte } = scanBinTerms(index, queryTerms);
  const matched: number[] = [];
  for (let d = 0; d < index.docs.length; d++) {
    if (scores[d] > 0) matched.push(d);
  }
  matched.sort((a, b) => scores[b] - scores[a] || compareCodepoints(index.docs[a].url, index.docs[b].url));

  const count = Math.min(max, matched.length);
  const results = new Array<RankedSearchHit>(count);
  for (let i = 0; i < count; i++) {
    const docId = matched[i];
    const doc = index.docs[docId];
    results[i] = {
      url: doc.url,
      title: doc.title,
      description: doc.description,
      kind: doc.kind,
      text: "",
      score: scores[docId],
      snippet: docSnippet(index, docId, queryTerms, bestChar, anchorChar, anchorByte),
    };
  }
  return { total: matched.length, results };
}

export function searchBinCorpusFor(index: SearchIndexBin, queryTerms: string[]): CorpusSearchHit[] {
  const { bestChar, anchorChar, anchorByte } = scanBinTerms(index, queryTerms);
  const out = new Array<CorpusSearchHit>(index.docs.length);
  for (let docId = 0; docId < index.docs.length; docId++) {
    const doc = index.docs[docId];
    out[docId] = {
      url: doc.url,
      title: doc.title,
      description: doc.description,
      kind: doc.kind,
      text: "",
      snippet: docSnippet(index, docId, queryTerms, bestChar, anchorChar, anchorByte),
    };
  }
  return out;
}
