// What the Worker does with a 404, and the counter that says whether it helped.
//
// Measured over three days of zone analytics before this existed (2026-09-28 to
// 2026-10-01, 34,272 requests, 3,237 of them 404): almost every miss had a
// deterministic answer, and none of the answers needed a model.
//
//   57%  a superseded /a/<name>.<hash8> URL (one crawler asked 1,737 times for
//        a sprite two releases old)
//   22%  vulnerability probes (.env, wp-, credentials.json), which stay 404
//    5%  agent discovery guesses (/.well-known/mcp, /AGENTS.md, ai-plugin.json)
//    2%  share cards asked for as .png, which have been .jpg since the cards
//        were re-rendered
//    1%  /<tool>.md, where a terminal tool answers at /<tool>.txt
//   <1%  superseded /i/ photo tiles, from the 2026-09-26 re-encode
//
// So the order here is a redirect when one URL is unambiguously meant, and
// otherwise a 404 that says where the real pages are. Every 404 carries Link
// headers to the sitemap, llms.txt and the ARD manifest, and a GENERIC 404 (the
// asset layer's empty one, or the clamp's "not found") gains a body listing the
// closest pages the sitemap knows, grouped by section. An agent that guessed
// /garage/resampe learns /garage/resample and /garage in the same response.
// That body is a Luna window when the caller names text/html (a browser), plain
// text by default, and Markdown or JSON when Accept asks for one, by the same
// rule the pages negotiate with. The JSON shape is the one
// /openapi.json declares as Error, so a client of the API reads a miss the way
// it reads any other failure.
//
// The sitemap is the authority for both halves. It is the list this site
// already publishes of what is real, build.ts's invariants hold it to the
// surface registry, and its paths carry the site's structure (/garage/*, /lwe/*,
// /writing/*), which is what "closest" is measured within.
//
// Every redirect is a 301. A browser may keep one to a fixed address for a day,
// and never one from an old hashed name, because that name's target moves on the
// next release (recoverNotFound says what went wrong). Nothing here is aliased to a
// resource this site does not serve: ai-plugin.json and the rest stay 404,
// because answering them would advertise a capability that is not here. /openapi.json is a real file
// since 2026-10-13 (it describes the keyless JSON endpoints), so the usual
// guesses at an OpenAPI path now point at it.
//
// Node-safe (gotcha 16): the contract suite imports it outside workerd.

import { lunaPage } from "./chrome.ts";
import { html } from "./html.ts";
import { HASHED_ASSETS, SHELL_PRELOAD_LINK } from "./shell-assets.ts";
import { AGENT_SURFACES } from "./site-manifest.ts";
import { compareCodepoints } from "./text.ts";
import { getThumbHashes } from "../photos.ts";
import { matchCrawler } from "../ledger.ts";
import { forMethod, namesHtml, wantsJson, wantsMarkdown } from "./http.ts";

export const MISS_LINKS = [
  '</sitemap.xml>; rel="sitemap"; type="application/xml"',
  '</llms.txt>; rel="alternate"; type="text/plain"; title="llms.txt summary"',
  '</.well-known/ard.json>; rel="ard"; type="application/json"',
].join(", ");

// Discovery guesses with an honest answer. Each target is a document this site
// serves in the format the guess implies.
// /.well-known/mcp, /.well-known/mcp.json and /mcp.json are MCP server-card
// probes, and the site's card is /.well-known/mcp/server-card.json.
// /.well-known/ai-catalog.json is ARD's predecessor path for ard.json.
// AGENTS.md is guidance for agents written in Markdown, and /llms.txt is this site's. The OpenAPI guesses are the
// JSON spellings only: a YAML path would be answered in a format it did not ask for.
// The developer-guide guesses (/docs, /api-docs and the like) go to /developers,
// the page that is that guide.
export const DISCOVERY_ALIASES: Readonly<Record<string, string>> = {
  "/docs": "/developers",
  "/docs/api": "/developers",
  "/api-docs": "/developers",
  "/api/docs": "/developers",
  "/developer": "/developers",
  "/swagger.json": "/openapi.json",
  "/api/openapi.json": "/openapi.json",
  "/.well-known/openapi.json": "/openapi.json",
  "/.well-known/mcp": "/.well-known/mcp/server-card.json",
  "/.well-known/mcp.json": "/.well-known/mcp/server-card.json",
  "/.well-known/ai-catalog.json": "/.well-known/ard.json",
  "/mcp.json": "/.well-known/mcp/server-card.json",
  "/agents.md": "/llms.txt",
  "/AGENTS.md": "/llms.txt",
};

// A path shaped like an API call. Its miss answers JSON unless the caller names
// HTML, because whatever asked for /v1/users or /data.json is going to parse
// the body, and a client that sends no Accept (or */*) still gets something it
// can read. A browser names text/html and gets the HTML page.
export const API_CALL_PATH = /\.json$|^\/api(?:\/|$)|^\/v\d+(?:\/|$)/i;

// The terminal tools answer a text frame at /<tool>.txt, and agents guess .md.
// Derived from the registry, so a new tool is covered by being registered.
const TEXT_TOOLS = new Set(AGENT_SURFACES.filter((s) => s.mimeType === "text/plain").map((s) => s.path));

const PROBE =
  /\.(?:php\d?|env|git|ya?ml|cgi|sql|bak|zip|tar|gz|ini|cfg|conf|pem|key|asp|aspx|jsp)\b|\/wp-|\/\.(?:aws|ssh|docker|config|s3cfg|zshrc|bash|anthropic)|%25|\/etc\/|credentials|composer\.json|appsettings|phpinfo|cgi-bin/i;

// No page lives at these, so there's nothing to respell and nothing close to
// offer. Agents asking for /.well-known/ files this site doesn't have were 1,814
// of the 8,307 404s in the week to 2026-12-26 and 49% of their CPU, and reading
// the sitemap to score its 64 pages was about 40% of a cold one. None of the 51
// paths they tried was close to a page.
const neverAPage = (path: string): boolean => PROBE.test(path) || path.startsWith("/.well-known/");

export function missBucket(path: string): string {
  if (path.startsWith("/a/")) return "stale-asset";
  if (path.startsWith("/i/")) return "stale-photo";
  if (path.startsWith("/og/")) return "share-card";
  if (PROBE.test(path)) return "probe";
  if (DISCOVERY_ALIASES[path] || /^\/\.well-known\/|^\/(?:agents?|mcp|openapi|ai-plugin|llms)\b/i.test(path)) return "discovery";
  if (path.endsWith(".md")) return "md-guess";
  return "page";
}

export function callerClass(ua: string | null): string {
  const s = String(ua || "");
  if (!s) return "empty";
  if (matchCrawler(s)) return "ai-crawler";
  if (/curl|wget|python|go-http|node|undici|axios|okhttp|java\/|httpx|aiohttp|scrapy|headless|puppeteer|playwright|bun\/|deno|reqwest/i.test(s))
    return "http-tool";
  if (/bot|crawl|spider|scan|fetch|monitor|preview|validator|feed/i.test(s)) return "other-bot";
  if (/mozilla/i.test(s)) return "browser";
  return "other";
}

// The sitemap, read once per isolate. The PROMISE is memoized, so concurrent
// cold misses share one read, and a failed read is dropped rather than kept:
// caching `[]` once pinned empty suggestions for an isolate's whole life after
// a single ASSETS blip.
type AssetsEnv = { ASSETS?: { fetch: (r: Request | string) => Promise<Response> } };
let _sitemap: Promise<string[]> | undefined;

/** The sitemap's paths. Empty when it cannot be read, which degrades every
 *  suggestion to the bare Link headers rather than failing the response. */
export function sitemapPaths(env: AssetsEnv): Promise<string[]> {
  _sitemap ??= (async () => {
    const r = await env.ASSETS?.fetch("https://assets.local/sitemap.xml");
    if (!r?.ok) throw new Error(`sitemap read: ${r ? r.status : "no ASSETS"}`);
    const xml = await r.text();
    return [...xml.matchAll(/<loc>\s*https?:\/\/[^/<]+([^<\s]*)\s*<\/loc>/g)].map((m) => m[1] || "/");
  })();
  return _sitemap.catch(() => {
    _sitemap = undefined;
    return [];
  });
}

/** Test seam, never called by the Worker (gotcha 28). */
export function _resetSitemap() {
  _sitemap = undefined;
}

/** The sitemap page a careless spelling meant: case, a trailing slash, `.html`,
 *  `/index`. These are the easy ones, and they need no guess. */
export function canonicalPage(path: string, pages: readonly string[]): string | null {
  const norm = (p: string) =>
    p
      .toLowerCase()
      .replace(/\/index(?:\.html?)?$/, "")
      .replace(/\.html?$/, "")
      .replace(/(?<!\/)\/+$/, "") || "/";
  const want = norm(path);
  const hit = pages.find((p) => norm(p) === want);
  return hit && hit !== path ? hit : null;
}

// The exact edit distance when it is at most `cap`, and cap + 1 otherwise. Two
// lower bounds let it stop early: the length difference, and the smallest value
// in a row, which no later row can go below. nearestPages keeps only pages
// within half the longer path, and most of the sitemap is further than that, so
// a cold /this-page-does-not-exist spent 2.1 ms filling tables for pages it then
// dropped (median of 7 fresh Node processes, 61 sitemap pages, 2026-12-07).
function editDistance(a: string, b: string, cap: number): number {
  if (Math.abs(a.length - b.length) > cap) return cap + 1;
  const row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let prev = row[0];
    row[0] = i;
    let least = i;
    const ai = a.charCodeAt(i - 1);
    for (let j = 1; j <= b.length; j++) {
      const cur = row[j];
      let v = prev + (ai === b.charCodeAt(j - 1) ? 0 : 1);
      if (cur + 1 < v) v = cur + 1;
      if (row[j - 1] + 1 < v) v = row[j - 1] + 1;
      row[j] = v;
      if (v < least) least = v;
      prev = cur;
    }
    if (least > cap) return cap + 1;
  }
  return Math.min(row[b.length], cap + 1);
}

// 1 minus the edit distance over the longer length: exact when it reaches
// `floor`, and only promised to stay under it otherwise.
function likeness(a: string, b: string, floor: number): number {
  const max = Math.max(a.length, b.length);
  return max ? 1 - editDistance(a.toLowerCase(), b.toLowerCase(), Math.floor(max * (1 - floor))) / max : 1;
}

/** The sitemap pages closest to a missing path, and the section they share.
 *  "Closest" is measured within the path's own section when the sitemap has
 *  one (a miss under /garage/ is compared with /garage's pages), and across the
 *  whole sitemap otherwise. A floor keeps an unrelated page from being offered
 *  as a near miss. */
export function nearestPages(path: string, pages: readonly string[], limit = 3): { section: string | null; pages: string[] } {
  const parts = path
    .replace(/(?<!\/)\/+$/, "")
    .split("/")
    .filter(Boolean);
  const top = parts.length > 1 ? `/${parts[0]}` : null;
  const section = top && pages.includes(top) ? top : null;
  const pool = section ? pages.filter((p) => p.startsWith(`${section}/`)) : pages.filter((p) => p !== "/");
  const leaf = parts.at(-1) || "";
  const floor = 0.5;
  const scored = pool
    .map((p) => ({ p, score: section ? likeness(leaf, p.slice(section.length + 1), floor) : likeness(path, p, floor) }))
    .filter((s) => s.score >= floor)
    .sort((a, b) => b.score - a.score || compareCodepoints(a.p, b.p));
  return { section, pages: scored.slice(0, limit).map((s) => s.p) };
}

export async function resolveMiss(url: URL, env: AssetsEnv): Promise<{ location: string; rule: string } | null> {
  const path = url.pathname;

  const asset = /^\/a\/(.+)\.([0-9a-f]{8})\.([a-z0-9]+)$/.exec(path);
  if (asset) {
    const current = HASHED_ASSETS[`${asset[1]}.${asset[3]}`];
    return current && current !== path ? { location: current, rule: "stale-asset" } : null;
  }

  const tile = /^\/i\/(.+?)(-400|-200)?\.([0-9a-f]{8})\.(avif|jpg)$/.exec(path);
  if (tile) {
    const [, stem, tier, , ext] = tile;
    const key = ext === "jpg" ? "j" : tier === "-400" ? "s" : tier === "-200" ? "x" : "a";
    const h = (await getThumbHashes(env))?.[stem]?.[key];
    const current = h ? `/i/${stem}${tier || ""}.${h}.${ext}` : null;
    return current && current !== path ? { location: current, rule: "stale-photo" } : null;
  }

  const card = /^\/og\/([a-z0-9-]+)\.png$/.exec(path);
  if (card) {
    const jpg = `/og/${card[1]}.jpg`;
    const r = await env.ASSETS?.fetch(new Request(`${url.origin}${jpg}`, { method: "HEAD" })).catch(() => null);
    return r?.ok ? { location: jpg, rule: "share-card" } : null;
  }

  const tool = /^(\/[a-z-]+)\.md$/.exec(path);
  if (tool && TEXT_TOOLS.has(tool[1])) return { location: `${tool[1]}.txt`, rule: "tool-text" };

  if (DISCOVERY_ALIASES[path]) return { location: DISCOVERY_ALIASES[path], rule: "discovery-alias" };

  if (neverAPage(path)) return null;
  const page = canonicalPage(path, await sitemapPaths(env));
  return page ? { location: page, rule: "canonical-page" } : null;
}

export function missBody(path: string, near: { section: string | null; pages: string[] }): string {
  const lines = [`404 Not Found: ${path}`, ""];
  if (near.pages.length) {
    lines.push(near.section ? `Closest pages in ${near.section}:` : "Closest pages:", ...near.pages.map((p) => `  ${p}`));
    if (near.section) lines.push(`Section index: ${near.section}`);
    lines.push("");
  }
  lines.push(
    "Every page on this site is listed in /sitemap.xml, summarized for agents in",
    "/llms.txt, and its agent resources are described in /.well-known/ard.json.",
  );
  return `${lines.join("\n")}\n`;
}

/** The same answer for a browser: a Luna window whose suggestions are links.
 *  A plain-text 404 left a visitor with paths to retype and no taskbar to leave
 *  by, which the spec's error-page rule (a way forward, in plain language)
 *  fails. noindex and no canonical, since the URL names nothing. */
export function missPage(path: string, near: { section: string | null; pages: string[] }): Promise<Response> {
  const link = (p: string) => html`<li><a href="${p}">${p}</a></li>`;
  const body = html`<h1>The page cannot be found</h1>
<p><code>${path}</code> isn't a page on aadhar.sh. It may have moved, or the link has a typo.</p>${
    near.pages.length
      ? html`
<h2>${near.section ? `Closest pages in ${near.section}` : "Closest pages"}</h2>
<ul>${near.pages.map(link)}</ul>${
          near.section
            ? html`
<p>Section index: <a href="${near.section}">${near.section}</a></p>`
            : ""
        }`
      : ""
  }
<h2>Where the pages are</h2>
<ul>
<li><a href="/">The homepage</a></li>
<li><a href="/sitemap.xml">/sitemap.xml</a>: every page on this site</li>
<li><a href="/llms.txt">/llms.txt</a>: the same map, summarized for agents</li>
</ul>`;
  return lunaPage({
    title: "The page cannot be found",
    path,
    robots: "noindex",
    status: 404,
    cache: "no-store",
    headers: { vary: "accept", link: `${SHELL_PRELOAD_LINK}, ${MISS_LINKS}` },
    // the section heading the trust pages use; lunaPage styles only the h1
    css: "h2 { font-family: var(--font-caption); font-size: var(--text-h2); color: var(--blue-40); margin: 16px 0 6px; font-weight: bold; line-height: 1.3; }",
    body,
  });
}

/** The same answer for a caller that asked for `text/markdown`: the pages as
 *  absolute links, so an agent can follow them without resolving anything. */
export function missMarkdown(origin: string, path: string, near: { section: string | null; pages: string[] }): string {
  const link = (p: string) => `[${p}](${origin}${p})`;
  const lines = ["# 404 Not Found", "", `\`${path}\` is not a page on ${new URL(origin).host}.`, ""];
  if (near.pages.length) {
    lines.push(near.section ? `## Closest pages in ${near.section}` : "## Closest pages", "", ...near.pages.map((p) => `- ${link(p)}`));
    if (near.section) lines.push("", `Section index: ${link(near.section)}`);
    lines.push("");
  }
  lines.push(
    "## Where the pages are",
    "",
    `- ${link("/sitemap.xml")}: every page on this site`,
    `- ${link("/llms.txt")}: the same map, summarized for agents`,
    `- ${link("/.well-known/ard.json")}: the agent resources this site serves`,
  );
  return `${lines.join("\n")}\n`;
}

/** The same answer as the Error object /openapi.json declares: the site's
 *  existing `{ ok: false, error }` shape, plus a machine code and a hint. */
export function missJson(origin: string, path: string, near: { section: string | null; pages: string[] }) {
  const body: Record<string, unknown> = {
    ok: false,
    error: `${path} is not a page or endpoint on ${new URL(origin).host}.`,
    code: "not_found",
    status: 404,
    hint: near.pages.length
      ? `Did you mean ${near.pages[0]}? Every page is listed in /sitemap.xml, and every JSON endpoint in /openapi.json.`
      : "Every page is listed in /sitemap.xml, and every JSON endpoint in /openapi.json.",
  };
  if (near.pages.length) body.suggestions = near.pages.map((p) => `${origin}${p}`);
  body.docs = `${origin}/developers`;
  return body;
}

export type MissOutcome = { response: Response; bucket: string; outcome: string };

/** Turn a 404 into a redirect where one URL is meant, and otherwise into a 404
 *  that says where the pages are. Never throws: a failure here returns the
 *  original 404 with the Link headers, which is what it would have been. */
export async function recoverNotFound(request: Request, env: AssetsEnv, response: Response): Promise<MissOutcome> {
  const url = new URL(request.url);
  const bucket = missBucket(url.pathname);
  try {
    const hit = await resolveMiss(url, env);
    if (hit) {
      // Which file is current is a fact about this release. For the seconds a deploy
      // takes to spread, a new page can ask the old release for its script and be sent
      // to the old one. Chrome 159 and WebKit 27.2 kept running that until a cached
      // redirect expired, with no further request (profiles on disk, 2026-12-27).
      const caching = hit.rule.startsWith("stale-") ? "no-store" : "public, max-age=86400";
      return {
        bucket,
        outcome: `redirect:${hit.rule}`,
        response: new Response(null, { status: 301, headers: { location: `${url.origin}${hit.location}${url.search}`, "cache-control": caching } }),
      };
    }
    // Only a GENERIC 404 is rewritten: the asset layer's empty one, and the
    // clamp's "not found" (lib/assets.ts serveAssetWith404Clamp). A handler that
    // wrote its own body (a JSON error, a route's own page) knows better than
    // this does what to say.
    const body = request.method === "HEAD" ? "" : await response.clone().text();
    if (/^(?:not found)?$/i.test(body.trim())) {
      const near = neverAPage(url.pathname) ? { section: null, pages: [] } : nearestPages(url.pathname, await sitemapPaths(env));
      // The body follows Accept the way the pages do (lib/http.ts): an agent
      // that asked for Markdown or JSON gets it, an API-shaped path gets JSON
      // unless HTML was named, a caller that named HTML gets the page, and
      // everyone else plain text.
      const json = wantsJson(request) || (API_CALL_PATH.test(url.pathname) && !namesHtml(request));
      const kind = wantsMarkdown(request) ? "md" : json ? "json" : namesHtml(request) ? "html" : "text";
      if (kind === "html") {
        const page = await missPage(url.pathname, near);
        return {
          bucket,
          outcome: near.pages.length ? "404:suggested" : "404",
          response: forMethod(request, page),
        };
      }
      const text =
        kind === "md"
          ? missMarkdown(url.origin, url.pathname, near)
          : kind === "json"
            ? `${JSON.stringify(missJson(url.origin, url.pathname, near), null, 2)}\n`
            : missBody(url.pathname, near);
      return {
        bucket,
        outcome: near.pages.length ? "404:suggested" : "404",
        response: new Response(request.method === "HEAD" ? null : text, {
          status: 404,
          headers: {
            "content-type": { md: "text/markdown", json: "application/json", text: "text/plain" }[kind] + "; charset=utf-8",
            "cache-control": "no-store",
            vary: "accept",
            link: MISS_LINKS,
          },
        }),
      };
    }
  } catch {
    /* fall through to the original, decorated */
  }
  const out = new Response(response.body, response);
  out.headers.append("link", MISS_LINKS);
  return { bucket, outcome: "404", response: out };
}

/** One data point per miss, answered or recovered. Never throws.
 *
 *  blob5 is the hostname because every preview version writes this same
 *  dataset (lib/preview.ts), and Workers Logs records none of their requests
 *  (gotcha 96). Measured 2026-11-07: ClaudeBot crawled preview URLs from
 *  early October, which the Workers Builds bot posts in this public repo's PR
 *  comments, and wrote 2,082 rows of 404s on /images/full keys that production
 *  301s.
 *  Read production as `blob5 = 'aadhar.sh'`. A version older than this field
 *  writes no blob5, so that filter drops its rows too. */
export function countMiss(env: { MISS_LEDGER?: AnalyticsEngineDataset }, request: Request, path: string, miss: MissOutcome) {
  try {
    env.MISS_LEDGER?.writeDataPoint({
      blobs: [callerClass(request.headers.get("user-agent")), miss.bucket, miss.outcome, path.slice(0, 96), new URL(request.url).hostname.slice(0, 64)],
      doubles: [1],
      indexes: [miss.bucket],
    });
  } catch {
    /* the ledger is best-effort; never break a response over it */
  }
}
