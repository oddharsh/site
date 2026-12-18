// ── the search pack unpacks to the index it was packed from ──────────────────
// /search, /search.json, /ask and the MCP search_site tool read
// search-index.pack where the build wrote one, and search-index.json where it
// did not (lib/search-pack.ts). Visitors must not be able to tell which: the
// pack has to give back every record field for field and in key order, its
// word index has to find exactly the bodies the regex finds, and the ranking
// has to return the same rows, scores and snippets from either.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { _resetSearchIndex, searchCorpusFor, searchSiteRanked } from "../../search.ts";
import type { SearchIndexFile } from "../search-pack.ts";
import { canon, packSearchIndex, unpackSearchIndex } from "../search-pack.ts";

// Bodies chosen to break a pack that counted anything but UTF-8 bytes, and a
// word index that folded case any way but the body regex's: `ſ` and the Kelvin
// sign uppercase to ASCII, which a non-unicode /i regex refuses; U+0345 folds
// to a capital iota; `İ` lowercases to two code units. The leading U+FEFF is
// one a default TextDecoder would drop.
const INDEX = {
  version: 1,
  generatedAt: "2026-12-08T00:00:00.000Z",
  records: [
    { url: "/a", title: "Brotli notes", description: "On dictionaries", text: 'brotli q11\nline two "quoted" \\ back', kind: "page" },
    { url: "/b", title: "Empty", description: "No body", text: "", kind: "utility" },
    { url: "/c", title: "Astral", description: "Emoji \u{1F600} and é", text: "\u{1F600} brotli e\u0301 \u2028 tail", kind: "writing" },
    { url: "/d", title: "Last", description: "Dictionary", text: "a dictionary for brotli", kind: "document" },
    {
      url: "/e",
      title: "Folding",
      description: "Case traps",
      text: "\uFEFF\u017Ftra\u00DFe \u212Aelvin kelvin \u0130stanbul \u0131rmak \u03B9\u0345\u03B9 \u1E9E \uFB01ne \u{1D400}b 2026 \u01C4\u01C5\u01C6",
      kind: "page",
    },
  ],
} satisfies SearchIndexFile;

const unpack = (pack: Uint8Array<ArrayBuffer>) => unpackSearchIndex(pack.buffer);

test("a pack unpacks to exactly the JSON it was packed from", () => {
  const { index } = unpack(packSearchIndex(INDEX));
  assert.equal(JSON.stringify(index), JSON.stringify(INDEX));
  assert.equal(index.records[2].text, "\u{1F600} brotli e\u0301 \u2028 tail");
  assert.deepEqual(Object.keys(index.records[0]), ["url", "title", "description", "text", "kind"]);
});

test("the built index round-trips through its pack, where a build exists", { skip: !existsSync(".build/public/search-index.json") }, () => {
  const json = readFileSync(".build/public/search-index.json", "utf8");
  assert.equal(JSON.stringify(unpack(packSearchIndex(JSON.parse(json))).index), json);
});

test("a pack whose lengths do not cover its bodies exactly is refused", () => {
  const pack = packSearchIndex(INDEX);
  const longer = new Uint8Array(pack.length + 1);
  longer.set(pack);
  assert.throws(() => unpack(longer), { message: `search pack: lengths cover ${pack.length} of ${pack.length + 1} bytes` });
  assert.throws(() => unpack(pack.slice(0, -1)), { message: `search pack: lengths cover ${pack.length} of ${pack.length - 1} bytes` });
  const wrongMagic = pack.slice();
  wrongMagic[0] ^= 1;
  assert.throws(() => unpack(wrongMagic), { message: "search pack: wrong magic number" });
  assert.throws(() => unpack(new TextEncoder().encode(JSON.stringify(INDEX))), { message: "search pack: wrong magic number" });
  assert.throws(() => unpack(pack.slice(0, 19)), { message: "search pack: 19 bytes is shorter than its counts" });
});

test("canon folds a code unit the way a non-unicode /i regex does", () => {
  assert.equal(canon("abc\u017F\u212A\u0345\u0131\u00DF\u{1D400}"), "ABC\u017F\u212A\u0399\u0131\u00DF\u{1D400}");
});

test("the word index finds exactly the bodies the regex finds, for every piece of every word", () => {
  const { bodiesMatching } = unpack(packSearchIndex(INDEX));
  // Every substring of two or more code units, of every word in every body, as
  // written and lowercased: more than the query terms lib/text.ts can produce.
  const pieces = new Set<string>();
  for (const { text } of INDEX.records) {
    for (const word of [...text.split(/[^\p{L}\p{N}]+/u), ...text.toLowerCase().split(/[^\p{L}\p{N}]+/u)]) {
      for (let from = 0; from < word.length; from++) for (let to = from + 2; to <= word.length; to++) pieces.add(word.slice(from, to));
    }
  }
  for (const extra of ["kelvin", "strasse", "ss", "fi", "istanbul", "\u03B9\u03B9\u03B9", "zz"]) pieces.add(extra);
  const wrong = [...pieces].flatMap((term) => {
    const matches = bodiesMatching(term);
    return INDEX.records.filter((r, at) => matches(at) !== new RegExp(term, "i").test(r.text)).map((r) => `${term} in ${r.url}`);
  });
  assert.deepEqual(wrong, []);
  assert.equal(pieces.size, 193);
  // The traps, by name: the Kelvin sign is not a k, U+0345 is an iota.
  const at = (term: string) => INDEX.records.flatMap((r, i) => (bodiesMatching(term)(i) ? [r.url] : []));
  assert.deepEqual(at("kelvin"), ["/e"]);
  assert.deepEqual(at("\u212Aelvin"), ["/e"]);
  assert.deepEqual(at("\u03B9\u03B9\u03B9"), ["/e"]);
  assert.deepEqual(at("brotli"), ["/a", "/c", "/d"]);
  assert.deepEqual(at("zz"), []);
});

// An ASSETS binding serving only the files given, and 404 for the rest.
const assetsFrom = (files: Record<string, string | Uint8Array<ArrayBuffer>>) => ({
  ASSETS: {
    async fetch(input) {
      const body = files[new URL(typeof input === "string" ? input : input.url).pathname];
      return body === undefined ? new Response(null, { status: 404 }) : new Response(body);
    },
  },
});

async function searches(env) {
  _resetSearchIndex();
  const ranked = await searchSiteRanked(env, "brotli dictionary", 10);
  _resetSearchIndex();
  const folded = await searchSiteRanked(env, "kelvin stanbul", 10);
  _resetSearchIndex();
  const corpus = await searchCorpusFor(env, "brotli");
  _resetSearchIndex();
  return { ranked, folded, corpus };
}

test("search ranks the same rows from the pack, the JSON, and the JSON behind a damaged pack", async () => {
  const json = JSON.stringify(INDEX);
  const pack = packSearchIndex(INDEX);
  const damaged = new Uint8Array(pack.length + 1);
  damaged.set(pack);
  const fromJson = await searches(assetsFrom({ "/search-index.json": json }));
  const fromPack = await searches(assetsFrom({ "/search-index.pack": pack }));
  const error = console.error;
  const logged: string[] = [];
  console.error = (line) => logged.push(String(line));
  let fromDamaged;
  try {
    fromDamaged = await searches(assetsFrom({ "/search-index.pack": damaged, "/search-index.json": json }));
  } finally {
    console.error = error;
  }
  assert.deepEqual(
    fromJson.ranked.results.map((r) => [r.url, r.score, r.snippet]),
    [
      ["/a", 9, 'brotli q11 line two "quoted" \\ back'],
      ["/d", 6, "a dictionary for brotli"],
      ["/c", 1, "\u{1F600} brotli e\u0301 tail"],
    ],
  );
  assert.deepEqual(
    fromJson.folded.results.map((r) => [r.url, r.score]),
    [["/e", 2]],
  );
  assert.equal(JSON.stringify(fromPack), JSON.stringify(fromJson));
  assert.equal(JSON.stringify(fromDamaged), JSON.stringify(fromJson));
  assert.equal(logged.length, 3);
  assert.match(logged[0], /^search: search-index\.pack unreadable, reading search-index\.json instead: Error: search pack: lengths cover \d+ of \d+ bytes$/);
});
