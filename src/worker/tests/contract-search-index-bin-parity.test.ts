// ── search-index.bin matches the JSON oracle on every query and snippet ──────
// Verifies the compact binary inverted index (lib/search-index-bin.ts) and
// search.ts's binary-first loader against the original lowercase-substring
// oracle across the built corpus, surrogate-pair boundaries, duplicate terms,
// metadata-only records, and 404 fallback behavior.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { _resetSearchIndex, searchCorpusFor, searchSite, searchSiteRanked } from "../search.ts";
import type { SearchRecord } from "../search.ts";
import { decodeSearchIndexBin, encodeSearchIndexBin, isSearchIndexBin, searchBinCorpusFor, searchBinRanked } from "../lib/search-index-bin.ts";
import { compareCodepoints, queryTerms as queryTermsOf, terms } from "../lib/text.ts";

const INDEX = ".build/public/search-index.json";
const built = existsSync(INDEX);

function oraclePrepare(records: SearchRecord[]) {
  return records.map((record) => ({
    record,
    fields: [record.title, record.description, record.text].map((v) => String(v || "").toLowerCase()),
  }));
}

function oracleSnippet({ record, fields }: { record: SearchRecord; fields: string[] }, queryTerms: string[]) {
  const [source, lower] = record.text ? [record.text, fields[2]] : [String(record.description || ""), fields[1]];
  if (!source) return "";
  const first =
    queryTerms
      .map((term) => lower.indexOf(term))
      .filter((n) => n >= 0)
      .sort((a, b) => a - b)[0] ?? 0;
  const start = Math.max(0, first - 70);
  return (
    (start ? "…" : "") +
    source
      .slice(start, start + 220)
      .replace(/\s+/g, " ")
      .trim() +
    (start + 220 < source.length ? "…" : "")
  );
}

const termsFor = (query: string) => {
  const q = String(query || "")
    .trim()
    .slice(0, 160);
  const meaningful = queryTermsOf(q).terms;
  return meaningful.length ? meaningful : terms(q);
};

function oracleRanked(prepared: ReturnType<typeof oraclePrepare>, query: string) {
  const queryTerms = termsFor(query);
  if (!queryTerms.length) return [];
  return prepared
    .map((entry) => {
      let score = 0;
      for (const term of queryTerms) {
        if (entry.fields[0].includes(term)) score += 8;
        if (entry.fields[1].includes(term)) score += 4;
        if (entry.fields[2].includes(term)) score += 1;
      }
      return score ? { entry, score } : null;
    })
    .filter((row): row is NonNullable<typeof row> => row !== null)
    .sort((a, b) => b.score - a.score || compareCodepoints(a.entry.record.url, b.entry.record.url))
    .slice(0, 50)
    .map(({ entry, score }) => ({ url: entry.record.url, score, snippet: oracleSnippet(entry, queryTerms) }));
}

test("search-index.bin preserves exact scores, ties, and snippets over the real corpus", { skip: !built && "needs a build" }, async () => {
  const records: SearchRecord[] = JSON.parse(readFileSync(INDEX, "utf8")).records;
  const bin = encodeSearchIndexBin(records);
  assert.equal(isSearchIndexBin(bin.buffer), true);

  const decoded = decodeSearchIndexBin(bin.buffer);
  assert.equal(decoded.docs.length, records.length);

  const prepared = oraclePrepare(records);
  const words = [
    ...new Set<string>(
      records.flatMap((r) =>
        `${r.title} ${r.description} ${r.text}`
          .toLowerCase()
          .split(/[^\p{L}\p{N}]+/u)
          .filter((w) => w.length > 1),
      ),
    ),
  ].sort();

  const qs = [
    ...words.filter((_, i) => i % 5 === 0),
    "Brotli Dictionary",
    "brotli brotli",
    "what does he think about agents",
    "WebMCP",
    "zstd brotli dcz",
    "Classic Chrome bridge",
    "chrome",
    "script",
    "LWE",
    "the",
  ];
  assert.ok(qs.length > 1000, `only ${qs.length} queries`);

  let compared = 0;
  for (const q of qs) {
    const qts = termsFor(q);
    const now = searchBinRanked(decoded, qts, 50).results.map(({ url, score, snippet }) => ({ url, score, snippet }));
    assert.deepEqual(now, oracleRanked(prepared, q), `binary search results differ for ${JSON.stringify(q)}`);
    compared += now.length;
  }
  assert.ok(compared > 5000, `only ${compared} results compared`);

  // Whole-corpus excerpts for /ask's Clef ranking must match in corpus order.
  for (const q of qs.filter((_, i) => i % 40 === 0)) {
    const qts = termsFor(q);
    const now = searchBinCorpusFor(decoded, qts).map((r) => r.snippet);
    assert.deepEqual(
      now,
      prepared.map((entry) => oracleSnippet(entry, qts)),
      `binary corpus excerpts differ for ${JSON.stringify(q)}`,
    );
  }
});

test("search-index.bin handles astral UTF-8 surrogate boundaries, duplicate terms, and empty bodies identically", () => {
  // Construct texts where start = first - 70 and start + 220 straddle 4-byte
  // UTF-8 emoji/astral letters (2 UTF-16 code units each), plus multi-byte BMP
  // symbols (em-dash, curly quotes) and an empty-body metadata record.
  const astral = "\u{1F680}"; // 4-byte UTF-8, 2 UTF-16 units
  const records: SearchRecord[] = [
    {
      url: "/astral-a",
      title: "Rocket launch — café",
      description: "Notes on rockets and propulsion",
      text: `${"a".repeat(25)}${astral.repeat(35)} needleword ${"b".repeat(180)}${astral.repeat(30)} tailend`,
      kind: "writing",
    },
    {
      url: "/astral-b",
      title: "Odd offset",
      description: "Odd UTF-16 boundary test",
      text: `${"x".repeat(26)}${astral.repeat(35)} superneedleword ${"y".repeat(181)}${astral.repeat(30)} end`,
      kind: "page",
    },
    {
      url: "/meta-only",
      title: "Only metadata",
      description: "Needle inside description with no body text at all",
      text: "",
      kind: "utility",
    },
  ];

  const bin = encodeSearchIndexBin(records);
  const decoded = decodeSearchIndexBin(bin.buffer);
  const prepared = oraclePrepare(records);

  for (const q of ["needle", "needle needle", "tailend", "rocket", "superneedle", "metadata"]) {
    const qts = termsFor(q);
    const got = searchBinRanked(decoded, qts, 20).results.map(({ url, score, snippet }) => ({ url, score, snippet }));
    assert.deepEqual(got, oracleRanked(prepared, q), `mismatch for ${JSON.stringify(q)}`);
    const corpusGot = searchBinCorpusFor(decoded, qts).map((r) => r.snippet);
    assert.deepEqual(
      corpusGot,
      prepared.map((entry) => oracleSnippet(entry, qts)),
      `corpus mismatch for ${JSON.stringify(q)}`,
    );
  }
});

test("searchSite loads search-index.bin first in one fetch and falls back to JSON on 404", async () => {
  const records: SearchRecord[] = [
    { url: "/alpha", title: "Alpha", description: "First page", text: "Binary index payload with brotli", kind: "page" },
    { url: "/beta", title: "Beta", description: "Second page", text: "Another page about agents", kind: "writing" },
  ];
  const bin = encodeSearchIndexBin(records);

  // 1) Binary asset present -> single fetch to /search-index.bin.
  _resetSearchIndex();
  const binPaths: string[] = [];
  const binEnv = {
    ASSETS: {
      async fetch(input: Request | string) {
        const path = new URL(input instanceof Request ? input.url : input).pathname;
        binPaths.push(path);
        if (path === "/search-index.bin") return new Response(bin);
        return new Response("not found", { status: 404 });
      },
    },
  };
  const binRes = await searchSite(binEnv, "brotli", 5);
  assert.equal(binRes.total, 1);
  assert.equal(binRes.results[0].url, "/alpha");
  assert.deepEqual(binPaths, ["/search-index.bin"]);

  // Second query reuses the isolate cache with zero additional fetches.
  const binRes2 = await searchSiteRanked(binEnv, "agents", 5);
  assert.equal(binRes2.total, 1);
  assert.equal(binRes2.results[0].url, "/beta");
  assert.deepEqual(binPaths, ["/search-index.bin"]);

  const corpus = await searchCorpusFor(binEnv, "brotli");
  assert.equal(corpus.length, 2);
  assert.equal(corpus[0].url, "/alpha");

  // 2) Binary asset 404 -> falls back cleanly to /search-index.json.
  _resetSearchIndex();
  const fallbackPaths: string[] = [];
  const jsonEnv = {
    ASSETS: {
      async fetch(input: Request | string) {
        const path = new URL(input instanceof Request ? input.url : input).pathname;
        fallbackPaths.push(path);
        if (path === "/search-index.json") return Response.json({ records });
        return new Response("not found", { status: 404 });
      },
    },
  };
  const jsonRes = await searchSite(jsonEnv, "brotli", 5);
  assert.equal(jsonRes.total, 1);
  assert.equal(jsonRes.results[0].url, "/alpha");
  assert.deepEqual(fallbackPaths, ["/search-index.bin", "/search-index.json"]);

  // 3) Binary asset present but unreadable -> logged, then the JSON answers.
  const otherVersion = bin.slice();
  new Uint32Array(otherVersion.buffer, 0, 2)[1] += 1;
  const logged: unknown[][] = [];
  const consoleError = console.error;
  console.error = (...args: unknown[]) => void logged.push(args);
  try {
    for (const [why, body] of [
      ["another version's header", otherVersion],
      ["a body cut off after the header", bin.slice(0, 64)],
    ] as const) {
      _resetSearchIndex();
      logged.length = 0;
      const res = await searchSite(
        {
          ASSETS: {
            async fetch(input: Request | string) {
              const path = new URL(input instanceof Request ? input.url : input).pathname;
              return path === "/search-index.bin" ? new Response(body) : Response.json({ records });
            },
          },
        },
        "brotli",
        5,
      );
      assert.deepEqual(
        res.results.map((r) => r.url),
        ["/alpha"],
        why,
      );
      assert.equal(logged.length, 1, `${why} is logged once`);
    }
  } finally {
    console.error = consoleError;
    _resetSearchIndex();
  }
});
