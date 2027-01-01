// /search — bounded server-side search over the generated public corpus.
// The index is static and loaded only on this route (or by the site MCP tool),
// keeping the homepage critical path free of search bytes and fan-out.
import { cachedRender } from "./lib/cache.ts";
import { SEARCH_LIMITS, clampParam } from "./lib/api-limits.ts";
import { lunaPage } from "./lib/chrome.ts";
import { unsafeHtml } from "./lib/html.ts";
import { esc, publicJsonResponse } from "./lib/http.ts";
import { noteFailure } from "./lib/failure-note.ts";
import { unpackSearchIndex } from "./lib/search-pack.ts";
import type { SearchIndexFile, SearchPack } from "./lib/search-pack.ts";
import { pickPassages, readPassagePack } from "./lib/passages.ts";
import type { Passage, PassageIndex } from "./lib/passages.ts";
import { compareCodepoints, queryTerms as queryTermsOf, terms } from "./lib/text.ts";

export type SearchRecord = {
  url: string;
  title: string;
  description: string;
  text: string;
  kind: "page" | "writing" | "document" | "utility";
};

type PreparedRecord = {
  record: SearchRecord;
  // The title and description, lowercased. The body is matched where it is,
  // through bodyMatchers, so it has no lowercase copy.
  fields: string[];
};

// The records, and for a query term, which of them hold it in their body: the
// pack's word index, or bodyMatchers over each body where the corpus came from
// the JSON. lib/search-pack.ts says why the two always agree.
type Corpus = { records: PreparedRecord[]; bodiesMatching: (term: string) => (record: number) => boolean };

let indexCache: Corpus | null = null;

/** What every door says when the corpus can't be read. */
export const SEARCH_FAILED = "the search index couldn't be read, so nothing was searched; try again in a minute";

/** Thrown for that alone, so a bug in scoring or ranking still surfaces as itself. */
export class SearchUnavailable extends Error {
  constructor(cause: unknown) {
    super(SEARCH_FAILED, { cause });
  }
}

// Test seam, never called by the worker, like _resetPhotoCaches in photos.ts.
// The corpus is cached per ISOLATE, which is right in production and becomes
// per-PROCESS under `bun test --no-isolate`: a worker running two files that
// stub different corpora serves the second file the first one's. Found
// 2026-09-29 when /ask's tests read an empty corpus after new test files
// reshuffled which files share a worker.
export function _resetSearchIndex() {
  indexCache = null;
  passageCache = null;
}

// The pack where the build wrote one (lib/search-pack.ts says what it saves),
// and the JSON it was packed from where it did not. A pack that is missing or
// will not unpack costs one extra read; the JSON answers either way.
async function readSearchIndex(env): Promise<SearchPack | { index: SearchIndexFile; bodiesMatching: null }> {
  const pack = await env.ASSETS.fetch("https://assets.local/search-index.pack");
  if (pack.ok) {
    try {
      return unpackSearchIndex(await pack.arrayBuffer());
    } catch (error) {
      // build.ts unpacks every pack it writes, so this is a deploy that went
      // wrong; say so, and answer from the JSON.
      console.error(`search: search-index.pack unreadable, reading search-index.json instead: ${error}`);
    }
  } else {
    await pack.body?.cancel();
  }
  const response = await env.ASSETS.fetch("https://assets.local/search-index.json");
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`search-index.json answered ${response.status}`);
  }
  return { index: await response.json(), bodiesMatching: null };
}

// Throws when the corpus can't be read. It answered an empty one until
// 2027-01-01, and every door then said "0 results", cacheable, for a page that
// exists. Each door says the search failed instead. Nothing is kept from a
// failed read, so the next request tries again.
async function getSearchIndex(env): Promise<Corpus> {
  if (indexCache) return indexCache;
  const { index: payload, bodiesMatching } = await readSearchIndex(env).catch((cause: unknown) => {
    throw new SearchUnavailable(cause);
  });
  if (!Array.isArray(payload?.records)) throw new SearchUnavailable("search-index.json holds no records");
  // The complete corpus is immutable for this Worker version. Normalize its
  // scoring fields once, after the lazy read, rather than allocating and
  // lowercasing every article for every query. Keep only completed data here:
  // an in-flight ASSETS promise belongs to the request that started it.
  //
  // Lowercasing the title and description is the only per-record pass. A
  // whitespace collapse used to run here too, on text the generator already
  // collapsed, and it was the most expensive line on the route: `\s+` matches
  // every single space, so it rebuilt all 590 KB of body text, 5.6-6.9ms of a
  // cold isolate's CPU (2026-10-07). snippet() collapses the 220 characters it
  // returns instead.
  //
  // The body text isn't lowercased either. It's 686 KB of the index's 705 KB
  // (63 records, 2026-10-09), and lowercasing it took 0.87-0.92 ms of a cold
  // isolate's prepare, against 0.21 ms to search it once lowercased. A
  // case-insensitive regex searches the original in about the same time, so
  // the copy only cost the cold request. bodyMatchers builds those per query.
  const prepared: PreparedRecord[] = payload.records.map((record: SearchRecord) => ({
    record,
    fields: [record.title, record.description].map((value) => String(value || "").toLowerCase()),
  }));
  indexCache = {
    records: prepared,
    bodiesMatching:
      bodiesMatching ??
      ((term) => {
        const [matcher] = bodyMatchers([term]);
        return (at) => Boolean(prepared[at].record.text) && matcher.test(prepared[at].record.text);
      }),
  };
  return indexCache;
}

// One case-insensitive matcher per query term, for the body text. Terms are
// runs of letters and digits (lib/text.ts), so the escape is a guard against a
// tokenizer that someday lets punctuation through, not something today's terms
// need.
const bodyMatchers = (queryTerms: string[]) => queryTerms.map((term) => new RegExp(RegExp.escape(term), "i"));

// The excerpt comes from the body, or the description when a record has none,
// starting near the first query term it contains. The body is searched with
// the query's matchers, so the position is the original text's own.
function snippet({ record, fields }: PreparedRecord, queryTerms: string[], matchers: RegExp[]) {
  const source = record.text || String(record.description || "");
  if (!source) return "";
  const at = record.text ? matchers.map((re) => source.search(re)) : queryTerms.map((term) => fields[1].indexOf(term));
  const first = at.filter((n) => n >= 0).sort((a, b) => a - b)[0] ?? 0;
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

// The per-term ceiling: a term that hits the title, the description AND the
// body scores 8 + 4 + 1. Exported because a raw additive score is meaningless
// without it — /ask reports NLWeb's `score` as a percentage of what the query
// could possibly have scored, and that denominator is terms x this.
export const SEARCH_TERM_MAX = 13;

/**
 * The ranking pass, with the score and the terms it was scored against still
 * attached. searchSite drops both, correctly: its callers (the /search page,
 * /search.json, the terminal and the MCP search_site tool) list results, and
 * "39" tells a reader nothing. /ask cannot drop them, because NLWeb's result
 * contract carries a `score` and a relevance number is only honest when you
 * can say what its ceiling was.
 */
export async function searchSiteRanked(env, query: string, limit: string | number | null = SEARCH_LIMITS.limitDefault) {
  const q = String(query || "")
    .trim()
    .slice(0, SEARCH_LIMITS.queryMax);
  // Agents ask this in sentences ("what does he think about agents"), and every
  // stopword in one scores against the body text of nearly every page at +1.
  // Enough of them and the ranking is decided by which page is longest. Terms
  // survive if dropping them would leave nothing to search on.
  const meaningful = queryTermsOf(q).terms;
  const queryTerms = meaningful.length ? meaningful : terms(q);
  const max = clampParam(limit, SEARCH_LIMITS.limitDefault, SEARCH_LIMITS.limitMax);
  // Before the index read: a query with no terms answers nothing either way,
  // and reading it first charged an empty MCP search the whole cold prepare.
  if (!queryTerms.length) return { query: q, terms: [], total: 0, returned: 0, results: [] };
  const { records, bodiesMatching } = await getSearchIndex(env);
  const matchers = bodyMatchers(queryTerms);
  const inBody = queryTerms.map(bodiesMatching);
  const results = records
    .map((entry, at) => {
      const { fields } = entry;
      let score = 0;
      for (let i = 0; i < queryTerms.length; i++) {
        const term = queryTerms[i];
        if (fields[0].includes(term)) score += 8;
        if (fields[1].includes(term)) score += 4;
        if (inBody[i](at)) score += 1;
      }
      return score ? { entry, score } : null;
    })
    .filter((row) => row !== null)
    .sort((a, b) => b.score - a.score || compareCodepoints(a.entry.record.url, b.entry.record.url));
  return {
    query: q,
    terms: queryTerms,
    total: results.length,
    returned: Math.min(max, results.length),
    // Only returned rows need an excerpt. Broad queries can match the whole
    // corpus, while the caller asks for as few as one result.
    results: results.slice(0, max).map(({ entry, score }) => ({
      ...entry.record,
      score,
      snippet: snippet(entry, queryTerms, matchers),
    })),
  };
}
/**
 * The whole corpus as excerpt-ready records, for /ask's Clef ranking, which
 * chooses across every page rather than reordering the lexical matches
 * (ask-rank.ts has the measurement). Each record carries the snippet the
 * lexical pass would have shown for this query, so a page Clef found without a
 * matching word still reads the same way in the answer.
 */
export async function searchCorpusFor(env, query: string) {
  const q = String(query || "")
    .trim()
    .slice(0, SEARCH_LIMITS.queryMax);
  const meaningful = queryTermsOf(q).terms;
  const queryTerms = meaningful.length ? meaningful : terms(q);
  const { records } = await getSearchIndex(env);
  const matchers = bodyMatchers(queryTerms);
  return records.map((entry) => ({ ...entry.record, snippet: snippet(entry, queryTerms, matchers) }));
}

export async function searchSite(env, query: string, limit: string | number | null = 20) {
  const ranked = await searchSiteRanked(env, query, limit);
  return {
    query: ranked.query,
    total: ranked.total,
    returned: ranked.returned,
    results: ranked.results.map(({ url, title, description, kind, snippet: excerpt }) => ({ url, title, description, kind, snippet: excerpt })),
  };
}

let passageCache: PassageIndex | null = null;

/**
 * The passages that answer `query` (lib/passages.ts). `ranked` is the page
 * ranking the caller settled on, Clef's or the lexical one. Passages are build
 * output, so where there is no build (`bun run dev`) there are none, and a
 * failure to read them leaves the page list standing on its own.
 */
export async function answerPassages(env, query: string, ranked: readonly string[]): Promise<Passage[]> {
  const q = String(query || "")
    .trim()
    .slice(0, SEARCH_LIMITS.queryMax);
  if (!q) return [];
  try {
    if (!passageCache) {
      const response = await env.ASSETS.fetch("https://assets.local/passages.pack");
      if (!response.ok) {
        await response.body?.cancel();
        return [];
      }
      passageCache = readPassagePack(new Uint8Array(await response.arrayBuffer()));
    }
    return pickPassages(q, passageCache, ranked);
  } catch (error) {
    console.error(`search: no passages for this answer, /passages.pack is unreadable: ${error}`);
    return [];
  }
}

/** searchSite plus the passages, which is what the search_site tool answers.
 *  /search.json, the /search page and the terminal list pages, so they don't
 *  pay for a second read; /ask is the REST route that quotes. */
export async function searchSiteWithPassages(env, query: string, limit: string | number | null = 20) {
  const found = await searchSite(env, query, limit);
  const passages = await answerPassages(
    env,
    query,
    found.results.map((r) => r.url),
  );
  return { ...found, passages };
}

export async function handleSearchJson(request, env, _ctx?, url = new URL(request.url)) {
  const query = url.searchParams.get("q") || "";
  if (!query.trim()) return publicJsonResponse({ ok: false, error: "q is required", results: [] }, 400, { noindex: true });
  try {
    return publicJsonResponse(await searchSite(env, query, url.searchParams.get("limit")), 200, { noindex: true });
  } catch (error) {
    if (!(error instanceof SearchUnavailable)) throw error;
    noteFailure(request, "search_index_unreadable", error.cause);
    return publicJsonResponse({ ok: false, error: SEARCH_FAILED, results: [] }, 503, { noindex: true });
  }
}

export async function handleSearch(request, env, ctx, url = new URL(request.url)) {
  const query = url.searchParams.get("q") || "";
  // Query-specific HTML must never share the blank/search result cache key.
  if (!query.trim()) return cachedRender(request, env, ctx, "/search", () => renderSearchPage());
  try {
    return renderSearchPage(query, await searchSite(env, query, url.searchParams.get("limit")));
  } catch (error) {
    if (!(error instanceof SearchUnavailable)) throw error;
    noteFailure(request, "search_index_unreadable", error.cause);
    return renderSearchPage(query, null);
  }
}

/** The /search page; null results say the corpus couldn't be read. */
export function renderSearchPage(query = "", results: Awaited<ReturnType<typeof searchSite>> | null = { query: "", total: 0, returned: 0, results: [] }) {
  const rows = (results?.results ?? [])
    .map(
      (result) =>
        `<li><a href="${esc(result.url)}"><b>${esc(result.title)}</b></a><small>${esc(result.kind)} · ${esc(result.url)}</small><p>${esc(result.snippet || result.description)}</p></li>`,
    )
    .join("\n");
  const body = `<h1>Search aadhar.sh</h1>
<form method="get" action="/search" class="search-form"><label for="search-q">Find something</label><input id="search-q" name="q" value="${esc(query)}" maxlength="160" autofocus title="Titles and body text across every public page here. One word usually beats a sentence."><button type="submit">Search</button></form>
${
  !query.trim()
    ? '<p class="hint">Search the public pages, writing, garage notes, and utility descriptions.</p>'
    : !results
      ? `<p class="summary">The search for <b>${esc(query)}</b> didn't run: its index couldn't be read. Try it again in a minute.</p>`
      : `<p class="summary">${results.total} result${results.total === 1 ? "" : "s"} for <b>${esc(query)}</b>.</p>${rows ? `<ol class="results">${rows}</ol>` : "<p>No matching public page.</p>"}`
}`;
  return lunaPage({
    title: "aadhar.sh/search",
    path: "aadhar.sh/search",
    route: "/search",
    width: 760,
    description: "Search the public pages and writing on aadhar.sh.",
    robots: "noindex",
    status: results ? 200 : 503,
    cache: results ? undefined : "no-store",
    css: `/*min*/.search-form{display:flex;align-items:center;gap:7px;margin:12px 0}.search-form label{white-space:nowrap;color:var(--ink-quiet);font-size:var(--text-xs)}.search-form input{flex:1;min-width:0;font:var(--text-ui) var(--font-ui);padding:5px 7px;border:1px solid oklch(55% .04 250);box-shadow:inset 1px 1px 2px var(--grey-70)}.search-form button{font:var(--text-xs) var(--font-ui);padding:5px 12px}.summary,.hint{color:var(--grey-48);font-size:var(--text-xs)}.results{padding-left:22px}.results li{padding:7px 0;border-bottom:1px solid var(--slate-88)}.results a{color:oklch(40% .13 255);text-decoration:none}.results a:hover{text-decoration:underline}.results small{display:block;color:oklch(55% 0 0);font:var(--text-2xs) var(--font-mono)}.results p{margin:3px 0 0;color:oklch(35% .02 255);font-size:var(--text-xs)}`,
    body: unsafeHtml(body),
  });
}
