// lib/security.ts — security headers applied to every worker-generated
// response. mirrors what's set on static assets via _headers: without this
// wrapper, the worker-rendered pages (/whoareyou, /around, /bot, /rn/admin,
// etc.) would skip _headers entirely and ship without CSP / Permissions-Policy.
import { PAGE_DICTIONARY, SPECULATION_RULES } from "./shell-assets.ts";
import { scriptHashesFor } from "./csp-hashes.ts";
import { CSP_LOOSE, cspHashed, withConnectSrcFor } from "./csp-policy.ts";
import { prefetchActivationHeader } from "../speculation.ts";
import { PREVIEW_ROBOTS } from "./preview.ts";

// There are NO external script or connect origins here. Browser-facing resources
// and connections are self-only; server-side route handlers document their own
// outbound calls separately.
//
// img-src is 'self' data: as of #186, and that is now the whole story:
// every image on every page comes from this origin. Spotify's two hosts sat here
// for as long as album art was hotlinked from a hover; #182 re-hosted it behind
// /rn/art/, and a cold incognito capture on 2026-07-30 measured 133 requests to
// exactly one host. An allowance nothing uses is a standing permission to
// hotlink again by accident, so it leaves with the last request that needed it.
// claim: csp-img-src-self-only
//
// The renderer enforces it: rn.ts emits NO image attribute for art it
// cannot re-host, precisely so a cover this policy would block renders as the
// tooltip's text card instead of a broken frame. The two changes are one change.
//
// The remaining allowance is the two 'unsafe-inline' tokens the buildless inline
// CSS/JS design requires, and script-src is working its way off its one (see the
// hash note below). The STYLE directive keeps its token and will: inline CSS is a
// hard rule here and the style-attribute surface is far larger, so this closes
// script injection and leaves style injection open. Describe it that way on
// /security rather than claiming a strict CSP.
//
// ── script-src, and why it is hashes rather than a nonce ─────────────────────
// A nonce has to be unique per response and it lives in the BODY. Build step 8
// precompresses every staged document into brotli q11 twins plus dcz deltas, served
// `encodeBody: "manual"`, and the runtime ships no brotli encoder to recompress with
// (docs/GOTCHAS.md gotcha 14). You cannot write a per-request nonce into bytes you already
// compressed at build time, so for these documents a nonce would mean giving up
// precompression on the render-blocking path to buy a marginally tidier policy.
// Hashes are computed from those same final bytes and cost nothing at request time.
//
// Verified 2026-07-30 in a real browser, because it is the one thing here worth not
// guessing at: under `script-src 'sha256-…'` with no 'unsafe-inline', a HASHED
// `<script type="speculationrules">` is allowed and an unhashed one raises exactly
// one script-src-elem violation. So the speculation-rules blocks needed no
// 'inline-speculation-rules' keyword, just an ordinary hash. (There are none
// since 2026-09-30: the ruleset is a same-origin file named by the
// Speculation-Rules header below, which 'self' covers.) `application/json`
// (the quiz data blocks) and `application/ld+json` are data blocks: never executed,
// never CSP-checked, never hashed.
// The policy strings (loose, hashed, and the shared tail) live in lib/csp-policy.ts,
// a leaf module, so lunaPage can compose a hashed policy without an import cycle.

// Returns the CSP header for a document, ALWAYS exactly one. A path with no hash
// entry gets the loose policy. That is no longer every live worker-rendered page:
// lunaPage hashes its own inline scripts at render time (lib/inline-csp.ts) and
// sends that policy with the bytes, which withSecurityHeaders below keeps because
// it is not the loose stamp. What still reaches this fallback is a page that does
// not come through lunaPage, one that fell open, and readable local dev. An EMPTY
// hash list is not that, and is the best case: a document with no inline script
// at all earns a bare `script-src 'self'`, the strictest this policy can be.
// Built once per page: PAGE_SCRIPT_HASHES holds one array per page, so its
// identity keys the policy string every HTML response of that page carries.
const HASHED_CSP = new WeakMap<readonly string[], string>();
export function cspHeadersFor(pathname) {
  const hashes = scriptHashesFor(pathname);
  if (!hashes) return { "content-security-policy": CSP_LOOSE };
  let csp = HASHED_CSP.get(hashes);
  if (csp === undefined) HASHED_CSP.set(hashes, (csp = cspHashed(hashes)));
  return { "content-security-policy": csp };
}

export const SECURITY_HEADERS = {
  "content-security-policy": CSP_LOOSE,
  // keep every token one a shipping browser still knows — an unrecognized
  // feature is inert and logs a console error. `browsing-topics` was dropped
  // 2026-07 for that reason (Topics API deprecated in Chrome 144, feature
  // removed), same fate as `interest-cohort` before it.
  "permissions-policy":
    "camera=(), microphone=(), geolocation=(), payment=(), usb=(), serial=(), bluetooth=(), midi=(), accelerometer=(), gyroscope=(), magnetometer=(), screen-wake-lock=(), hid=(), idle-detection=()",
  "x-frame-options": "DENY",
  "x-content-type-options": "nosniff",
  "referrer-policy": "strict-origin-when-cross-origin",
};

// Chrome leaves `document.modelContext` undefined for an ordinary visitor
// unless the document carries this token, so without it webmcp.js registers
// nothing (nav.js skips the import when there's no ModelContext). Chromestatus
// lists the trial as Chrome 149 to 156, extended to 162; this token's payload
// reads origin https://aadhar.sh:443, feature WebMCP, expiry 2027-03-30. It's a
// header on every HTML response because every page loads nav.js, and the 65
// sitemap pages all reach this function (each carries speculation-rules,
// checked 2026-11-26), so _headers needs no copy. A lapsed or renewed trial
// needs a new token from developer.chrome.com/origintrials; the test
// contract-webmcp-origin-trial fails 30 days before any token in
// ORIGIN_TRIALS expires, and routes:check asserts every nav.js page serves them.
export const WEBMCP_ORIGIN_TRIAL =
  "AgpCVjtSAP60jY6U9Y1zAu530HvFYuRHKMPbAg6vWN9PYED17DigmDPA6q9xp1EBJouUQRRDJfAdicT8Mi5jTw8AAABJeyJvcmlnaW4iOiJodHRwczovL2FhZGhhci5zaDo0NDMiLCJmZWF0dXJlIjoiV2ViTUNQIiwiZXhwaXJ5IjoxODA2MzY0ODAwfQ==";

// Every trial token an HTML response carries, merged into one comma-separated
// Origin-Trial header so a second trial (speculation.ts names the
// prefetch-activation beacon as waiting on one) appends instead of colliding.
export const ORIGIN_TRIALS: readonly string[] = [WEBMCP_ORIGIN_TRIAL];

const HOMEPAGE_DISCOVERY_LINKS = [
  '</sitemap.xml>; rel="sitemap"; type="application/xml"',
  '</llms.txt>; rel="alternate"; type="text/plain"; title="llms.txt summary"',
  '</rn/tracks>; rel="service-desc"; type="application/json"; title="current rn playlist as JSON"',
  '</.well-known/http-message-signatures-directory>; rel="http-message-signatures-directory"; type="application/http-message-signatures-directory+json"',
  '</.well-known/security.txt>; rel="security-policy"; type="text/plain"',
  '</.well-known/api-catalog>; rel="api-catalog"; type="application/linkset+json"',
  '</.well-known/mcp/server-card.json>; rel="service-desc"; type="application/json"; title="Aadharsh site MCP server card"',
  '</.well-known/agent-card.json>; rel="service-desc"; type="application/json"; title="Aadharsh site agent card"',
  '</.well-known/ard.json>; rel="ard"; type="application/json"; title="ARD manifest"',
  // Webmention discovery (W3C Webmention 3.1.2): a sender fetches the page it
  // linked and follows this rel. /garage/* and /lwe/* carry it from _headers and
  // /writing from its renderer, so the homepage was the one page a sender could
  // reach without finding the endpoint. It's header only, because the body ships
  // as a q11 twin and a dcz delta, and a <link> in <head> would re-mint both.
  '</webmention>; rel="webmention"',
];

export const HOMEPAGE_DISCOVERY_LINK = HOMEPAGE_DISCOVERY_LINKS.join(", ");

// `pathname` is optional and only used to pick this document's hashed CSP and
// name it in the prefetch activation beacon. Callers that don't have one (the
// /lens self-fetch, which is an internal scan and not a navigable document)
// simply omit it and get CSP_LOOSE and no beacon header, which is the correct
// answer for a response no browser navigates to.
// `opts.noindex` marks the whole response as unindexable. The dispatcher sets it
// on every hostname that is not the canonical site, Workers preview URLs among
// them: those serve a byte-identical copy of the site from a *.workers.dev host
// (lib/preview.ts explains why that must never be indexed).
// Deleting a header that isn't there changes nothing, and still throws when the
// headers carry the Fetch spec's "immutable" guard.
function headersAreMutable(headers: Headers): boolean {
  try {
    headers.delete("x-probe");
    return true;
  } catch (error) {
    if (error instanceof TypeError) return false;
    throw error;
  }
}

/**
 * Whether a document request is offered the page dictionary.
 *
 * Chromium fetches the dictionary at idle on every page that names it, 14,846 B
 * of brotli, and it pays back only on a later page of the site. On the week to
 * 2026-11-22, 64 cold Chromium page views a day fetched it and 12.9 views a day
 * used one; of the human cold Chromium views, 4% arrived from another page of
 * the site and the rest landed from outside, which is a one-page visit far more
 * often than not. `bun run user-bytes` put serving no dictionary at all at
 * -7,911 B a view, nearly all of it these fetches.
 *
 * So the dictionary is offered to a navigation from this site (the visitor is
 * already browsing), to a request that holds a dictionary (a returning visitor,
 * who has to learn the new one after a roll), and to a client that sends no
 * Sec-Fetch-Site at all, which keeps its old behaviour. A landing from outside
 * goes without; its second page offers it.
 */
export function offersDictionary(request: Request): boolean {
  const site = request.headers.get("sec-fetch-site");
  return site === null || site === "same-origin" || request.headers.has("available-dictionary");
}

/**
 * Sets or strips the page-dictionary Link entry to match this request's
 * offersDictionary, on a response that may carry another request's answer.
 * Workers Cache stores a CachedPages response keyed by path alone, so a hit
 * holds the Link decision of whichever visitor filled that colo's copy
 * (gotcha 139). The default entrypoint runs on every request, hit or miss, and
 * passes what CachedPages returned through here.
 *
 * Rebuilt with the response itself as init, which keeps encodeBody on a
 * precompressed body (gotcha 13). `dictionary` is a parameter because the
 * source tree's PAGE_DICTIONARY is empty until the build bakes it.
 */
export function withDictionaryOffer(response: Response, offer: boolean, dictionary: string = PAGE_DICTIONARY): Response {
  if (!dictionary) return response;
  if (!(response.headers.get("content-type") ?? "").startsWith("text/html")) return response;
  const current = response.headers.get("link") ?? "";
  // Entries are split at a comma followed by `<`, so a comma inside a quoted
  // parameter stays put.
  const kept = current.split(/,\s*(?=<)/).filter((entry) => entry !== "" && !entry.includes('rel="compression-dictionary"'));
  if (offer) kept.push(`<${dictionary}>; rel="compression-dictionary"`);
  const next = kept.join(", ");
  if (next === current) return response;
  const rebuilt = new Response(response.body, response);
  if (next === "") rebuilt.headers.delete("link");
  else rebuilt.headers.set("link", next);
  return rebuilt;
}

export function withSecurityHeaders(response, pathname?, opts: { noindex?: boolean; offerDictionary?: boolean } = {}) {
  const ct = response.headers.get("content-type") || "";
  // Redirects and images don't need (and shouldn't carry) document-level headers. A
  // page's 304 does: a browser copies them onto the page it stored, where the asset
  // layer's CSP_LOOSE would replace the hashed policy (Chrome 159, 2026-12-26).
  const pageNotModified = response.status === 304 && ct.startsWith("text/html");
  const bare = (response.status >= 300 && response.status < 400 && !pageNotModified) || ct.startsWith("image/");
  // They do need noindex: a 301 chain and an R2 photo are both indexable on their
  // own, so a preview that only marked its HTML would still leak a duplicate image
  // corpus and a set of redirect targets.
  // A route's own directive survives only when it already forbids indexing:
  // routeCensus sends `index` for production, and a bare has() check let that
  // ship the preview copy of /lens/census indexable.
  const noindex = opts.noindex === true && !/\b(?:noindex|none)\b/i.test(response.headers.get("x-robots-tag") ?? "");
  if (bare && !noindex) return response;

  // A Response this Worker built has mutable headers and is stamped in place,
  // which skips a Headers copy and a Response rebuild per page (0.3 + 0.8 us
  // under bun, 1.6 + 2.9 us on node 22, measured 2026-11-03). One from fetch() or
  // the ASSETS binding is immutable, so it is rebuilt first, with itself as init
  // because an init object would drop encodeBody (gotcha 13).
  if (!headersAreMutable(response.headers)) response = new Response(response.body, response);
  const { headers } = response;
  if (noindex) headers.set("x-robots-tag", PREVIEW_ROBOTS);
  if (bare) return response;

  for (const [k, v] of Object.entries(SECURITY_HEADERS)) {
    if (!headers.has(k)) headers.set(k, v);
  }
  // Everything below means something only on a document, and this site counts the
  // bytes a JSON or text response would spend on it.
  if (!ct.startsWith("text/html")) return response;

  // Per-document script-src, for the staged documents the build could hash.
  // A route that composed its OWN policy keeps it (lens.ts does, for the framed
  // view; so does lunaPage). The generic stamp is not that. Every staged document
  // arrives from the ASSETS binding with `_headers`' copy of CSP_LOOSE already on
  // it, so a bare `.has()` bail treats the asset layer's default as a deliberate
  // choice and skips the hashed policy for exactly the documents the hashes were
  // built for. That is invisible: the loose policy still ships, the page still
  // works, and nothing reports. Compare against the known stamp instead, which
  // distinguishes "no opinion" from "an opinion".
  const stamped = headers.get("content-security-policy");
  const policy = stamped === null || stamped === CSP_LOOSE ? cspHeadersFor(pathname)["content-security-policy"] : stamped;
  // Widened last, so a built page and lunaPage's live render widen alike.
  headers.set("content-security-policy", pathname ? withConnectSrcFor(pathname, policy) : policy);
  // Tell the browser where to report that a speculated copy of THIS document
  // was actually used for a navigation. See speculation.ts for why the server
  // has to be the one counting, and for the origin-trial caveat that keeps this
  // header inert (and harmless: an unknown response header is ignored) until
  // Chrome enables the feature for this origin.
  if (pathname && !headers.has("on-prefetch-activation")) headers.set("on-prefetch-activation", prefetchActivationHeader(pathname));
  // The speculation ruleset, by reference. Every HTML response names the one
  // content-hashed /a/speculation.<hash8>.json (lib/shell-assets.ts), and Chrome
  // fetches and applies it as if it were an inline block, in parallel with the
  // body rather than when the parser reaches the end of it. Same-origin, so
  // script-src 'self' covers the fetch and no page needs a hash for it. Empty in
  // readable dev.
  if (SPECULATION_RULES && !headers.has("speculation-rules")) headers.set("speculation-rules", `"${SPECULATION_RULES}"`);
  const served = (headers.get("origin-trial") ?? "")
    .split(",")
    .map((token) => token.trim())
    .filter(Boolean);
  const missing = ORIGIN_TRIALS.filter((token) => !served.includes(token));
  if (missing.length > 0) headers.set("origin-trial", [...served, ...missing].join(", "));
  // Every HTML surface—static, deterministically rendered, or live—teaches the
  // browser the same immutable page dictionary. Static/deterministic routes can
  // use it immediately on the next navigation; live pages still seed it for
  // their links without paying a blocking fetch (the relation is idle-loaded).
  // A request that only lands (offersDictionary) isn't taught it.
  const link = headers.get("link");
  if (PAGE_DICTIONARY && opts.offerDictionary !== false && !link?.includes('rel="compression-dictionary"')) {
    const offer = `<${PAGE_DICTIONARY}>; rel="compression-dictionary"`;
    headers.set("link", link ? `${link}, ${offer}` : offer);
  }
  return response;
}
