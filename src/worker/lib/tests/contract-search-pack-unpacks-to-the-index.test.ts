// ── the search pack unpacks to the index it was packed from ──────────────────
// /search, /search.json, /ask and the MCP search_site tool read
// search-index.pack where the build wrote one, and search-index.json where it
// did not (lib/search-pack.ts). Visitors must not be able to tell which: the
// pack has to give back every record field for field and in key order, and
// the ranking has to return the same rows, scores and snippets from either.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { _resetSearchIndex, searchCorpusFor, searchSiteRanked } from "../../search.ts";
import type { SearchIndexFile } from "../search-pack.ts";
import { packSearchIndex, unpackSearchIndex } from "../search-pack.ts";

// Bodies chosen to break a pack that counted anything but UTF-16 code units or
// split on anything but its one header newline.
const INDEX = {
  version: 1,
  generatedAt: "2026-12-08T00:00:00.000Z",
  records: [
    { url: "/a", title: "Brotli notes", description: "On dictionaries", text: 'brotli q11\nline two "quoted" \\ back', kind: "page" },
    { url: "/b", title: "Empty", description: "No body", text: "", kind: "utility" },
    { url: "/c", title: "Astral", description: "Emoji \u{1F600} and é", text: "\u{1F600} brotli e\u0301 \u2028 tail", kind: "writing" },
    { url: "/d", title: "Last", description: "Dictionary", text: "a dictionary for brotli", kind: "document" },
  ],
} satisfies SearchIndexFile;

test("a pack unpacks to exactly the JSON it was packed from", () => {
  const pack = packSearchIndex(INDEX);
  assert.equal(pack.slice(pack.indexOf("\n") + 1), 'brotli q11\nline two "quoted" \\ back\u{1F600} brotli e\u0301 \u2028 taila dictionary for brotli');
  assert.equal(JSON.stringify(unpackSearchIndex(pack)), JSON.stringify(INDEX));
  assert.equal(unpackSearchIndex(pack).records[2].text, "\u{1F600} brotli e\u0301 \u2028 tail");
});

test("the built index round-trips through its pack, where a build exists", { skip: !existsSync(".build/public/search-index.json") }, () => {
  const json = readFileSync(".build/public/search-index.json", "utf8");
  assert.equal(JSON.stringify(unpackSearchIndex(packSearchIndex(JSON.parse(json)))), json);
});

test("a pack whose lengths do not cover its bodies exactly is refused", () => {
  const pack = packSearchIndex(INDEX);
  assert.throws(() => unpackSearchIndex(pack + "x"), { message: `search pack: lengths cover ${pack.length} of ${pack.length + 1} characters` });
  assert.throws(() => unpackSearchIndex(pack.slice(0, -1)), { message: `search pack: lengths cover ${pack.length} of ${pack.length - 1} characters` });
  assert.throws(() => unpackSearchIndex(pack.replace('"text":0', '"text":-1')), /search pack: \/b has no body length/);
  assert.throws(() => unpackSearchIndex(JSON.stringify(INDEX)), /search pack: no header line/);
});

// An ASSETS binding serving only the files given, and 404 for the rest.
const assetsFrom = (files: Record<string, string>) => ({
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
  const corpus = await searchCorpusFor(env, "brotli");
  _resetSearchIndex();
  return { ranked, corpus };
}

test("search ranks the same rows from the pack, the JSON, and the JSON behind a damaged pack", async () => {
  const json = JSON.stringify(INDEX);
  const pack = packSearchIndex(INDEX);
  const fromJson = await searches(assetsFrom({ "/search-index.json": json }));
  const fromPack = await searches(assetsFrom({ "/search-index.pack": pack }));
  const error = console.error;
  const logged: string[] = [];
  console.error = (line) => logged.push(String(line));
  let fromDamaged;
  try {
    fromDamaged = await searches(assetsFrom({ "/search-index.pack": pack + "x", "/search-index.json": json }));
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
  assert.equal(JSON.stringify(fromPack), JSON.stringify(fromJson));
  assert.equal(JSON.stringify(fromDamaged), JSON.stringify(fromJson));
  assert.equal(logged.length, 2);
  assert.match(
    logged[0],
    /^search: search-index\.pack unreadable, reading search-index\.json instead: Error: search pack: lengths cover \d+ of \d+ characters$/,
  );
});
