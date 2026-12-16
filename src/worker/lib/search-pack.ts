// lib/search-pack.ts — /search-index.json repacked so the Worker parses only
// the part that is JSON.
//
// The index is 749 KB and 686 KB of that is page body text, which the ranking
// only regex-tests and slices. Reading it with response.json() decodes the
// bytes and then runs JSON.parse over every body; a cold /search.json spent
// most of its time there. The pack is one JSON line holding the index with
// each record's `text` replaced by its length in UTF-16 code units, then a
// newline, then every body back to back. Unpacking parses the line and slices
// the bodies out of the decoded string, which V8 does without copying.
//
// Measured 2026-12-08 on the production index, one cold request per fresh Node
// process through the whole Worker bundle, median of 15: /search.json 6.39 to
// 5.70 ms, /search 7.77 to 7.05, /ask 8.84 to 7.45. The profile says where:
// JSON.parse's 1.0 ms is gone, and the 1.5 ms UTF-8 decode stays, because the
// bodies still have to become a string for the ranking to read.
//
// build.ts step 1i writes the pack beside search-index.json, which stays
// as it is: /ask publishes that file, and outside readers parse it.
// search.ts falls back to the JSON wherever no pack exists (`bun run dev`,
// the contract fixtures).
import type { SearchRecord } from "../search.ts";

// What tools/generate-search-index.ts writes.
export type SearchIndexFile = { version: number; generatedAt: string; records: SearchRecord[] };

/** The pack for `index`: JSON with `text` as a length, a newline, the bodies. */
export function packSearchIndex(index: SearchIndexFile): string {
  const bodies: string[] = [];
  const records = index.records.map((record) => {
    bodies.push(record.text);
    return { ...record, text: record.text.length };
  });
  return `${JSON.stringify({ ...index, records })}\n${bodies.join("")}`;
}

/** The index a pack holds, field for field and in key order what
 *  JSON.parse(search-index.json) gives. Throws on a pack whose lengths do not
 *  account for its bodies exactly. */
export function unpackSearchIndex(pack: string): SearchIndexFile {
  const newline = pack.indexOf("\n");
  if (newline < 0) throw new Error("search pack: no header line");
  const index = JSON.parse(pack.slice(0, newline));
  if (!index || !Array.isArray(index.records)) throw new Error("search pack: header has no records");
  let at = newline + 1;
  for (const record of index.records) {
    const length = record?.text;
    if (!Number.isInteger(length) || length < 0) throw new Error(`search pack: ${record?.url} has no body length`);
    record.text = pack.slice(at, at + length);
    at += length;
  }
  if (at !== pack.length) throw new Error(`search pack: lengths cover ${at} of ${pack.length} characters`);
  return index;
}
