import { signedFetch } from "./lib/botauth.ts";
import { SUBREQUEST_CAP_FREE, createBudget, recordBudget } from "./lib/budget.ts";
import type { Budget } from "./lib/budget.ts";
import { deleteSWRKV, swrKV } from "./lib/cache.ts";
import { lunaPage } from "./lib/chrome.ts";
import { mapWithConcurrency } from "./lib/crawl.ts";
import { EMPTY, html, joinHtml, unsafeHtml } from "./lib/html.ts";
import type { Html } from "./lib/html.ts";
import { islandResponse } from "./lib/island.ts";
import { asList, asNumber, asRecord, asText } from "./lib/parse.ts";
import { cappedRequestBody, esc, isOwnerBust, publicCacheControl, publicJsonResponse, secretMatches, wantsMarkdown } from "./lib/http.ts";
import { span } from "./lib/trace.ts";

// ── /rn redirect target ─────────────────────────────────────────────
// the link on the site is static (/rn). the redirect target lives in KV
// under the key "playlist-id" (just the 22-char spotify id).
//
// updating after a rollover (desktop-friendly):
//   bookmark https://aadhar.sh/rn/admin?secret=<RN_BUST_SECRET>
//   click bookmark → paste new playlist URL → submit.
// updating from a shortcut / curl:
//   https://aadhar.sh/rn/set?secret=<RN_BUST_SECRET>&url=<new playlist url>
//
// required binding:  RN_KV (cloudflare.config.ts)
// required env:      RN_BUST_SECRET (Worker secret)
//
// if KV is empty (first deploy, or you deliberately cleared it), the
// redirect falls back to the playlist URL hardcoded below.
export const RN_FALLBACK = "https://open.spotify.com/playlist/4IRq9W1N2tOWHhH0O3vXiF";

// cacheTtl for the reads of "playlist-id" that sit on a request path. The key is
// written exactly once, by hand, at /rn/set; a rollover is a monthly event, so
// this is the window a swap takes to reach every colo. 900 is picked from both
// ends. It has to clear 600 to help /rn/tracks at all, which is in
// CACHEABLE_PATHS (routes.ts) at s-maxage=600 and so only reads KV on a miss. And it
// stays inside the 1800 getTracksSWR already spends on the payload this id
// selects, so the pointer can never be the stalest thing in the chain. /rn itself
// is `no-store`, so without a colo cache every redirect pays a central round trip
// for 22 characters.
//
// Two readers deliberately opt OUT below: cronEnrichTracks (off the request path,
// and it should enrich the playlist that is set NOW) and /rn/admin (a read-back of
// what you just wrote, which must never be able to lie).
export const PLAYLIST_ID_CACHE_TTL = 900;

const PLAYLIST_ID = /^[0-9A-Za-z]{22}$/;
const FALLBACK_ID = RN_FALLBACK.slice(RN_FALLBACK.lastIndexOf("/") + 1);

// The stored playlist id, or null when it is unset or not a Spotify id. A KV
// failure THROWS: /rn/tracks and the cron report it as their own outcome.
// `fresh` skips the colo cache, for the two readers named above.
export async function readPlaylistId(env, { fresh = false } = {}): Promise<string | null> {
  if (!env?.RN_KV) return null;
  const id = await env.RN_KV.get("playlist-id", fresh ? undefined : { cacheTtl: PLAYLIST_ID_CACHE_TTL });
  return id && PLAYLIST_ID.test(id) ? id : null;
}

// The playlist to show right now: the stored one, else the fallback. A KV
// failure falls back too, since every caller of this would rather show the
// fallback playlist than nothing.
export async function currentPlaylistId(env): Promise<string> {
  return (await readPlaylistId(env).catch(() => null)) ?? FALLBACK_ID;
}

// /rn redirects browsers to Spotify and answers Markdown readers locally,
// including MCP (the surface registry declares that representation). The live
// document uses the same payload as /rn/tracks; it has no hand-authored twin.
export async function handleRn(request, env, ctx) {
  if (wantsMarkdown(request)) return handleRnMarkdown(request, env, ctx);

  return new Response(null, {
    status: 302,
    headers: {
      "location": await playlistUrl(env),
      "cache-control": "no-store, must-revalidate",
      "referrer-policy": "no-referrer",
    },
  });
}

// The playlist the redirect points at, resolved the same way for both
// representations so the Markdown one cannot cite a different playlist than the
// one a browser is sent to.
async function playlistUrl(env) {
  return `https://open.spotify.com/playlist/${await currentPlaylistId(env)}`;
}

// ── /rn/tracks handlers ─────────────────────────────────────────────
// returns the current "rn" playlist's track list as JSON. data is pulled
// from spotify's public embed pages — three tiers of scrape:
//
//   1. playlist embed → gives the ordered track list (IDs, titles, durations,
//      explicit flag, audio preview URLs). Inline, in scrapePlaylistTracks.
//   2. track embed    → gives the album cover URL + the artist list with
//      stable Spotify URIs (the playlist embed only has a joined "Artist A,
//      Artist B" subtitle string with no IDs). Cron, in cronEnrichTracks.
//   3. artist embed   → gives the artist's profile picture. Cron, same pass.
//
// the artist payload is cached in KV under `artist:<id>` for ARTIST_KV_TTL
// since artist photos rarely change; subsequent playlist refreshes don't
// re-scrape known artists. tracks themselves live under `tracks:<playlist-id>`,
// fresh for RN_TRACKS_TTL and served stale past it (getTracksSWR), so
// per-page-load cost is zero.
//
// shape returned:
//   { playlist_id, playlist_name, fetched_at,
//     tracks: [{ id, title, artists_text, artists: [{id, name, spotify_url,
//                image_url}], image_url, song_link_url, spotify_url,
//                duration_ms, preview_url, is_explicit }] }
//
// force-refresh with /rn/tracks?bust=<RN_BUST_SECRET>.
// Spotify scrape goes through signedFetch (lib/botauth.ts): the AadharshBot UA
// plus a required Web Bot Auth signature (RFC 9421). If the signing key is not
// available, the scrape fails closed instead of making an unsigned request.
// The embed pages are public + cacheable, so neither the UA nor the signature
// affects what Spotify serves.
export const RN_TRACKS_TTL = 3600; // 1h: playlist tracks payload
export const ARTIST_KV_TTL = 30 * 86400; // 30d: artist profile (rarely changes)

// Spotify serves the same art under several interchangeable CDN aliases, and
// this file asks for art in two independent places: the per-track embed (tier 2)
// and the per-artist embed (tier 3). Nothing makes those two scrapes agree on a
// hostname, so one album cover can come back as image-cdn-fa under one track and
// image-cdn-ak under another. Browsers cache by origin, so identical bytes then
// download twice, over two TLS handshakes to two origins.
//
// Measured on a cold incognito load, 2026-07-30: ab67616d…3ba2c arrived from
// both hosts at 50,045 and 50,043 bytes, decoding to an identical 49,727. That
// is 48.9 KB and a whole extra connection spent on bytes already in cache, out
// of 849.9 KB of album art on that page.
//
// i.scdn.co is Spotify's canonical image host and is ALREADY in the CSP, so
// this narrows what the page talks to rather than widening it. Verified the same
// day that all three hosts return byte-identical objects: sha256 matched across
// three different image hashes, i.scdn.co included.
//
// Applied where the URL is EMITTED rather than only where it is scraped. Artist
// records live in KV for ARTIST_KV_TTL (30 days) and the tracks payload for
// RN_TRACKS_TTL, so normalizing at the scrape alone would leave a month-long
// tail of already-cached aliases. The emit path is the one choke point every
// source flows through, cache included.
//
// Deliberately narrow: only a /image/ path on a recognized alias is rewritten.
// Anything else (mosaic.scdn.co, a shape Spotify has not shipped yet, a value
// that will not even parse) passes through exactly as found, because a wrong
// rewrite here is a broken image and the fallback is a URL that already works.
const SPOTIFY_ART_ALIAS = /^image-cdn-[a-z0-9]+\.spotifycdn\.com$/i;
export function canonicalArtUrl(raw) {
  if (!raw) return raw;
  try {
    const u = new URL(raw);
    if (SPOTIFY_ART_ALIAS.test(u.hostname) && u.pathname.startsWith("/image/")) {
      u.hostname = "i.scdn.co";
      return u.toString();
    }
  } catch {
    /* not parseable as a URL: leave it alone rather than guess */
  }
  return raw;
}

// ── /rn/art/<hash>-<width>-<v> — album + artist art, re-hosted and resized ────
//
// WHY this exists. Measured on a cold incognito load, 2026-07-30: 849.9 KB of
// Spotify art against 148.5 KB of first-party transfer, 18 unique covers at
// ~47 KB each. The art is hover-gated, so a visitor who never touches the track
// list pays none of it, but it was still the largest thing on the page by a wide
// margin AND the last cross-origin asset class the site served. Both problems
// have the same fix.
//
// Spotify's hash IS a content address, which is what makes this cheap to run.
// A playlist change mints new hashes, which miss the cache and fetch on demand,
// so the scrape gains NO new responsibility and there is no sync job. Nothing
// ever needs purging either: an unreferenced hash is simply never requested
// again and caches.default evicts it on its own. That is the same property that
// let THUMB_VERSION retire once /i/<stem>.<hash8> shipped, and the reason this
// needs none of the ARCHIVE_VERSION machinery /images/full does — those URLs get
// overwritten in place, and a Spotify hash never is.
//
// ART_VERSION rides the PUBLIC path rather than a private cache key, because a
// 1-year immutable response cannot be corrected any other way. Bump it to
// re-tune width or quality; old URLs keep serving whatever they already cached,
// which is why the handler does not validate the version beyond its shape.
// 2: quality 82 -> 63 (2026-08-17). Old URLs keep serving their q82 bytes for
// the rest of their year, which is exactly what this constant is for.
export const ART_VERSION = 2;

// The browser path now uses only 240px AVIF for the 120px box. Keep accepting
// the already-minted 120px and JPEG URLs at this handler boundary: old cached
// fragments can still name them for RN_TRACKS_TTL, and an immutable URL must not
// turn into a 404 just because new markup stopped emitting it.
const ART_WIDTHS = new Set([120, 240]);

// Format stays explicit in every artifact URL. Never replace this with
// format:auto + Vary:Accept: one URL would then answer with different bytes per
// browser and depend on three cache layers honouring Vary perfectly. The new
// browser markup simply emits one of these explicit resources instead of a set.
const ART_EXT = { avif: "image/avif", jpg: "image/jpeg" };

// 40 lowercase hex, which is every Spotify image id observed (16-char kind
// prefix + 24-char digest). This regex is the ONLY thing standing between this
// route and an open image proxy anyone could aim at any host, so it is an
// allowlist of shape, not a sanitizer — nothing is stripped or repaired, a
// non-match is a 404.
const ART_HASH = /^[0-9a-f]{40}$/;
const ART_PATH = /^\/rn\/art\/([0-9a-f]{40})-(\d{2,4})-(\d{1,4})\.(avif|jpg)$/;

// Pull the content address out of any Spotify image URL we recognize. Returns
// null for everything else (mosaic.scdn.co, a shape Spotify has not shipped
// yet, a non-URL). Browser markup drops those images: the CSP is first-party
// only, so emitting the original Spotify URL would guarantee a broken frame.
export function spotifyArtHash(raw) {
  if (!raw) return null;
  try {
    const u = new URL(canonicalArtUrl(raw));
    if (u.hostname !== "i.scdn.co") return null;
    const id = u.pathname.slice("/image/".length);
    return u.pathname.startsWith("/image/") && ART_HASH.test(id) ? id : null;
  } catch {
    return null;
  }
}

// The one hover resource, built server-side and handed over as an attribute
// rather than derived in tooltip.js. The URL scheme and ART_VERSION therefore
// live in exactly one file and a re-tune never needs client and worker guesses.
export function artUrls(raw) {
  const hash = spotifyArtHash(raw);
  if (!hash) return null;
  const at = (w, ext) => `/rn/art/${hash}-${w}-${ART_VERSION}.${ext}`;
  const avif2x = at(240, "avif");
  // `warm` names the same URL the browser gets, so warmArtCache never needs to
  // reverse-engineer a browser attribute. One URL: 240px AVIF is the 2x display
  // tier of the 120px card. Pairing it with a JPEG img.src fallback and a 120w
  // candidate made current Chromium log the chosen resource on every rebuild of
  // the hover card, for two representations of one tiny surface.
  return { src: avif2x, warm: avif2x };
}

// The hover attributes for one art URL — and NOTHING when the art cannot be
// re-hosted, which is the half that lets the CSP be honest.
//
// No fallback to the original Spotify URL: since #182 img-src is 'self' data:,
// so emitting a spotifycdn URL here would produce a frame the browser refuses to
// load, and a broken image is a worse answer than no image. Dropping the
// attribute lands the row on paths that already exist and already read well —
// a track falls through to buildTrackContent's text card (title, artists,
// duration), an artist to no tooltip at all, which is exactly what a cover-less
// track has always done.
//
// So the shapes that reach here are the shapes that were always possible:
// mosaic.scdn.co collage covers, and anything Spotify ships that this file has
// not learned yet. Loud enough to find in the logs, quiet enough not to break a
// page over.
function artAttrs(kind: "track" | "artist", rawUrl): Html {
  if (!rawUrl) return EMPTY;
  const art = artUrls(rawUrl);
  if (!art) return EMPTY;
  return kind === "track" ? html` data-track-image="${art.src}"` : html` data-artist-image="${art.src}"`;
}

export function handleRnArt(request, env, ctx, url = new URL(request.url)) {
  return rnArt(request, env, ctx, {}, url);
}

// `budget` is the art warm's ledger, charged at the moment each call is made:
// 1 for the probe, then exactly 2 on a miss (the transform, then the put or the
// fallback fetch, never both). Charging at the call rather than reserving the
// worst case up front is what lets six concurrent lanes spend the ledger to the
// last unit. A URL the ledger cannot afford answers `x-art-cache: skipped`.
// A separate export for the same reason as rnTracksHtml: the router passes the
// request URL in the fourth slot.
export async function rnArt(request, env, ctx, opts: { budget?: Budget }, url = new URL(request.url)) {
  const skipped = () => new Response(null, { status: 503, headers: { "cache-control": "no-store", "x-art-cache": "skipped" } });
  const m = ART_PATH.exec(url.pathname);
  if (!m) return new Response("not found", { status: 404, headers: { "cache-control": "no-store" } });
  const [, hash, widthRaw, , ext] = m;
  const width = Number(widthRaw);
  // An unknown width would otherwise be a free transformation anyone could mint
  // by hand, 5,000 times, against an allowance that is meant to last the month.
  if (!ART_WIDTHS.has(width)) {
    return new Response("not found", { status: 404, headers: { "cache-control": "no-store" } });
  }

  // The public URL already carries hash + width + version, so it IS the cache
  // key; none of the ?av= indirection photos.ts needs applies to an address that
  // names its own bytes.
  const cache = caches.default;
  const cacheable = request.method === "GET";
  if (cacheable) {
    if (opts.budget && !opts.budget.afford(1)) return skipped();
    const hit = await cache.match(request);
    if (hit) {
      const r = new Response(hit.body, hit);
      r.headers.set("x-art-cache", "hit");
      return r;
    }
  }

  if (opts.budget && !opts.budget.afford(2)) return skipped();
  const upstream = `https://i.scdn.co/image/${hash}`;
  // fit:scale-down never enlarges, so a source already smaller than the tier is
  // passed through at its own size instead of being upscaled into a bigger file
  // than the original.
  let res: Response | null = null;
  try {
    res = await fetch(upstream, {
      // 63 rather than 82, matching the number the photo pipeline gives avifenc.
      // The two encoders are different, so the number alone proves nothing and the
      // sweep is what justifies it. Measured against the real Cloudflare AVIF
      // encoder on four covers from the live playlist, ssimulacra2 at the 120px
      // size the art is actually DISPLAYED at:
      //
      //   q82   88.67  89.85  88.67  88.82     16013  7348  15148  13331 bytes
      //   q70   86.43  87.74  85.33  87.30     12765  5947  12289  11263
      //   q63   83.73  86.53  83.83  85.12     11136  5293  10929  10313
      //
      // ~27% off, and the floor to compare against is what this site already
      // ships: the 200px photo tier every DPR-1 visitor gets measures 78-80 at
      // ITS display size, so q63 art sits above the grid it sits next to. Judging
      // at 240px would have been the wrong test and reads ~5 points harsher.
      cf: { image: { width, fit: "scale-down", format: ext === "jpg" ? "jpeg" : "avif", quality: 63 } },
    });
  } catch {
    res = null;
  }

  // Every way the transform can fail lands here, and they are not exotic: the
  // Images Free plan returns 9422 once 5,000 unique transformations are used up
  // in a month, and whether cf.image needs a zone toggle at all is UNVERIFIED on
  // this zone (the docs say any zone hosting a Worker, another page implies a
  // toggle). Falling back to the untransformed original makes the worst case a
  // bigger image rather than a broken tooltip, and makes the toggle question
  // something to confirm from production rather than a launch blocker.
  let transformed = true;
  if (!res || !res.ok) {
    transformed = false;
    try {
      res = await fetch(upstream);
    } catch {
      res = null;
    }
  }
  if (!res || !res.ok) {
    return new Response("upstream unavailable", { status: 502, headers: { "cache-control": "no-store" } });
  }

  const headers = new Headers();
  // The URL declared a format, so trust it over an upstream content-type only
  // when the transform actually ran. A fallback body is Spotify's original JPEG
  // whatever the path claims, and labelling that as AVIF would break the one
  // path that exists to keep things working.
  headers.set("content-type", transformed ? ART_EXT[ext] : res.headers.get("content-type") || "image/jpeg");
  // Only a TRANSFORMED response earns a year. An untransformed fallback is the
  // symptom of a temporary condition (a monthly allowance, a zone toggle), and
  // pinning it immutable would outlive the cause by eleven months.
  headers.set("cache-control", transformed ? "public, max-age=31536000, immutable" : "public, max-age=300");
  headers.set("x-content-type-options", "nosniff");
  headers.set("x-art-transformed", transformed ? "1" : "0");
  const out = new Response(res.body, { status: 200, headers });
  if (cacheable && ctx && transformed) {
    // store a clean clone, then mark THIS response a miss — same tee as
    // photos.ts, so the cached copy never carries the marker.
    ctx.waitUntil(cache.put(request, out.clone()));
    out.headers.set("x-art-cache", "miss");
  }
  return out;
}

// ── warming that cache, which is the whole reason the hover felt slow ─────────
//
// WHY. Re-hosting the art first-party (#182) traded a globally warm CDN for a
// cache nobody had populated yet, and `caches.default` is PER-COLO. Measured in
// production 2026-08-10 against the live playlist, 15 unique covers: 11 answered
// `x-art-cache: miss` at 390-840ms (~600ms median) while the 4 warm ones came
// back in 180-270ms. Spotify's own CDN served the same image in 98-232ms and was
// warm essentially everywhere. So the tooltip sat on its grey placeholder
// (luna.css, `.xp-tooltip .cover.album`) for over half a second on first hover.
//
// The miss rate is not evenly spread, either. A playlist change mints new hashes
// (that content-addressing is what makes the whole scheme cheap to run), so the
// person who changed the playlist is reliably the first to hover every fresh
// cover, in whichever colo they are sitting in. The owner sees the cold path far
// more often than a visitor does, which is exactly how this got noticed.
//
// WHAT THIS COSTS A VISITOR: nothing. It runs in `ctx.waitUntil` after the
// fragment response has already been sent, so the browser issues no extra
// request and downloads no extra byte. What it spends is worker subrequests and
// Cloudflare Images transformations, and it spends them in the colo that is
// about to serve the hover.
//
// The transformation budget survives this because Images bills per UNIQUE
// transformation per calendar month, so warming the same URL in twenty colos
// still counts once. One tier across ~35 images is ~35 a playlist against the
// Free plan's 5,000, and the plan errors rather than charging an overage.
export const WARM_MAX_URLS = 40;

// The URL set one warm may touch, as a PURE function so it is testable without
// a `caches` global (the contract suite also runs under plain node, gotcha 16).
//
// Covers first, then artist pictures. Both are hover surfaces, but a track row
// is the whole row while an artist link is a few words inside it, so covers earn
// the head of the list for when the cap bites.
export function artWarmList(payload, origin) {
  const tracks = Array.isArray(payload?.tracks) ? payload.tracks : [];
  const seen = new Set<string>();
  const add = (raw) => {
    const art = artUrls(raw);
    // No hash means no re-hosted URL to warm: a mosaic collage cover, or a shape
    // this file has not learned yet. artAttrs already emits nothing for those, so no
    // request is coming and there is nothing to prepare for.
    if (art && seen.size < WARM_MAX_URLS) seen.add(origin + art.warm);
  };
  for (const t of tracks) add(t.image_url);
  for (const t of tracks) for (const a of t.artists || []) add(a.image_url);
  return [...seen];
}

// THERE IS NO SET-WIDE GUARD, on purpose. Probing `urls[0]` and returning early
// on a hit rests on the premise that "these URLs are minted and warmed together,
// so the first one being present means this colo has already paid for this
// playlist." That premise is false, and measurably so: a single HOVER warms one
// URL, `/rn/art` responses are `immutable, max-age=31536000`, and the first
// track's cover is the likeliest thing in the list to be hovered first. So one
// visitor hovering row 1 disabled the warm for every other cover and artist in
// that colo, for a year, silently.
//
// Verified in production 2026-08-10 on the build that shipped it: `urls[0]`
// answered `x-art-cache: hit`, and 11 of 13 artist images that the warm should
// have covered were still cold. The 120w tier was the control, cold at 13 of 13,
// exactly as expected since nothing warms that tier.
//
// Skipping the guard costs one `cache.match` per URL, because `handleRnArt`
// ALREADY probes the cache first and returns the hit without transforming. So a
// fully warm colo pays one cache lookup per URL (at most WARM_MAX_URLS), which
// is the cheap case anyway. The guard bought a rounding error and cost the
// feature.
//
// THAT LOOKUP IS A SUBREQUEST, and so is the cache.put. On Workers Free the
// Cache API shares fetch's 50 calls per invocation (Workers limits page, "Cache
// API limits"). Until 2026-10-30 this fanned out all 40 URLs at once, so a cold
// colo spent 40 on cache.match before the first transform, 10 on transforms,
// and then every cache.put was refused. Production traces 2026-10-23 to 10-30:
// 120 of 120 warms read warmed 9-10, failed 30-31, already 0, and the refused
// puts were Workers Issue a40bfd76 (353 hits, all visitor GETs of this
// fragment, none on the :07/:37 probe). The warm stored nothing at all. Now
// rnArt charges a ledger at each call and skips what it cannot afford.
//
// Held back for what this invocation spends outside the ledger: a lapsed SWR
// stamp rescrapes in its own waitUntil, ~7 subrequests (scrapePlaylistTracks).
const WARM_BUDGET_RESERVE = 8;
// Enough lanes that a cold colo finishes in a few transforms' time (~600ms
// each). Lanes that probe at the same moment the ledger runs dry each waste
// one probe, so a cold colo warms 12 to 14 covers a fragment miss, and the
// next miss in that colo finds those as cheap hits and warms further down.
const WARM_LANES = 6;

export async function warmArtCache(payload, request, env, ctx) {
  const none = { warmed: 0, already: 0, untransformed: 0, failed: 0, skipped: 0, spent: 0 };
  // `caches` is a BARE GLOBAL that may not be declared at all, and referencing
  // an undeclared identifier to hand it to a parser throws ReferenceError, so
  // `typeof` is the only operator that can ask the question. This is the one
  // class lib/parse.ts cannot cover.
  // oxlint-disable-next-line no-restricted-syntax
  if (!ctx || typeof caches === "undefined") return none;
  const urls = artWarmList(payload, new URL(request.url).origin);
  if (!urls.length) return none;

  const budget = createBudget(SUBREQUEST_CAP_FREE, { reserve: WARM_BUDGET_RESERVE });
  const outcomes = await mapWithConcurrency(urls, WARM_LANES, async (u) => {
    try {
      // Call the handler directly instead of fetching our own origin. A self
      // fetch would cost a second worker invocation per cover to reach this
      // same function, and `handleRnArt` already does its own cache.put.
      const res = await rnArt(new Request(u), env, ctx, { budget });
      // DRAIN the body. handleRnArt caches `out.clone()`, which tees the stream,
      // and a tee branch nobody reads can back-pressure the branch being written
      // to the cache. These are 5-19KB images, so buffering them is free.
      if (res.body) await res.arrayBuffer();
      // handleRnArt marks its own response, so the warm can report what it
      // actually DID rather than how many URLs it considered. That distinction
      // is the whole reason the broken guard went unnoticed: the old attribute
      // counted intent, and intent looked identical to success.
      //
      // The same mistake survived one level down until 2026-10-09: anything
      // that wasn't a hit read as `warmed`, including handleRnArt's 502. In
      // production that 502 is mostly the 50-subrequest cap: a cold cover costs
      // one or two fetches, and 71 of the 79 warms traced 2026-10-02 to 10-09
      // found nothing cached and tried all 40 (one CDG trace threw "Too many
      // subrequests" while its span still read warmed 40). Only `miss` means a
      // transformed cover went to cache.put. A 200 without it is the
      // untransformed fallback, which is served but never stored.
      const mark = res.headers.get("x-art-cache");
      if (mark === "hit") return "already";
      if (mark === "miss") return "warmed";
      if (mark === "skipped") return "skipped";
      return res.ok ? "untransformed" : "failed";
    } catch {
      return "failed";
    }
  });

  const count = (o: string) => outcomes.filter((x) => x === o).length;
  return {
    warmed: count("warmed"),
    already: count("already"),
    untransformed: count("untransformed"),
    failed: count("failed"),
    skipped: count("skipped"),
    spent: budget.spent,
  };
}

// Both representations carry `x-robots-tag: noindex`, which is what robots.txt
// used to try to say with `Disallow: /rn/tracks` and could not. The playlist is a
// live JSON feed and an HTML fragment: worth FETCHING (the homepage Link header,
// the api-catalog and llms.txt both point agents at it) and worthless in
// a search index. Disallow blocks the fetch and so blocks its own noindex; this
// header is the one that expresses the actual intent.
function trackResponse(payload, status = 200, format = "json") {
  if (format === "html") {
    // The homepage's tracks island (lib/island.ts): islandResponse carries the
    // x-island marker that proves this body is OUR fragment, since a 500, 522 or
    // 1101 from the edge is also text/html and also resolves fine. Unlike the
    // default island this fragment is cacheable, because the playlist is shared
    // by everyone.
    return islandResponse(renderTrackListHtml(payload), { "cache-control": publicCacheControl(status) }, status);
  }
  return publicJsonResponse(payload, status, { noindex: true });
}

// Traced as `rn.tracks.load` with the OUTCOME on the span, because this handler
// has four quite different ways to answer and three of them are 200s carrying an
// error object. A status code alone cannot tell "played from a warm SWR hit"
// apart from "no playlist configured" apart from "Spotify refused the scrape",
// and the second homepage fragment going quiet is exactly the kind of thing that
// otherwise gets noticed by eye, weeks later.
async function loadRnTracks(request, env, ctx) {
  return span("rn.tracks.load", (s) => loadRnTracksInner(request, env, ctx, s));
}

async function loadRnTracksInner(request, env, ctx, s) {
  if (!env.RN_KV) {
    s.setAttribute("rn.outcome", "no_kv_binding");
    return { payload: { error: "no kv binding", tracks: [] }, status: 500 };
  }
  const playlistId = await span("rn.tracks.playlist_id", () => readPlaylistId(env));
  if (!playlistId) {
    s.setAttribute("rn.outcome", "no_playlist_set");
    return { payload: { error: "no playlist set", tracks: [] }, status: 200 };
  }
  s.setAttribute("rn.playlist_id", playlistId);

  const cacheKey = `tracks:${playlistId}`;

  // optional bust: drop the value, whose metadata carries the freshness stamp.
  if (await isOwnerBust(request, env)) {
    s.setAttribute("rn.busted", true);
    await span("rn.tracks.bust", () => deleteSWRKV(env, cacheKey));
  }

  // SWR (same shape as the photo manifest): stale serves instantly, a lapsed
  // stamp refreshes in the background. only a true cold start (or a bust)
  // pays the 3-tier Spotify scrape inline.
  let payload;
  try {
    payload = await span("rn.tracks.swr", () => getTracksSWR(env, ctx, playlistId, { buildOnMiss: true }));
  } catch (e) {
    // the reason is otherwise swallowed entirely — the 502 body says only
    // "scrape failed", and this catch is the last place the actual error exists.
    s.setAttribute("rn.outcome", "scrape_failed");
    s.setAttribute("rn.error", (e && e.message) || String(e));
    return { payload: { error: "scrape failed", tracks: [] }, status: 502 };
  }
  s.setAttribute("rn.outcome", "ok");
  s.setAttribute("rn.track_count", Array.isArray(payload?.tracks) ? payload.tracks.length : 0);
  return { payload, status: 200 };
}

// `/rn/tracks` is the stable machine contract. Keep its representation fixed
// so callers do not need to negotiate against a browser-oriented HTML shape.
export async function handleRnTracks(request, env, ctx) {
  // A KV throw used to escape as Cloudflare's HTML 1101 page from the
  // machine-facing contract. It answers in the endpoint's own error shape.
  let result;
  try {
    result = await loadRnTracks(request, env, ctx);
  } catch (e) {
    console.error("rn/tracks: load failed", e);
    return trackResponse({ error: "playlist read failed", code: "storage_unavailable", tracks: [] }, 503, "json");
  }
  // No playlist set is a 200 for the homepage fragment, whose island renders an
  // error row from it, but a machine reading this contract needs the status to
  // say the read did not produce a playlist. Only this route remaps it.
  if (result.status === 200 && result.payload?.error) {
    return trackResponse({ ...result.payload, code: "no_playlist" }, 503, "json");
  }
  return trackResponse(result.payload, result.status, "json");
}

// `/rn/tracks.html` is the browser fragment contract the homepage hydrates from.
// It intentionally returns `<li>` rows, not a full document.
//
// It is also the one request that reliably precedes a hover, in the colo that
// will serve it, which is what makes it the right place to hang the art warm.
// The JSON twin deliberately does NOT warm: `/rn/tracks` is the machine-facing
// contract, and an agent reading it is never going to hover an album cover.
//
// The warm cannot delay the fragment — waitUntil runs after this response is
// already on the wire — and it fires far less often than it looks. The fragment
// is `s-maxage=600`, so the edge answers most requests without waking the worker
// at all, and after the first warm the cache probe inside short-circuits.
//
// The route calls handleRnTracksHtml. `rnTracksHtml(..., { warm: false })` is
// for callers that are not a visitor, which today means the :07/:37 perf probe.
// It is a separate export rather than a fourth parameter on the handler because
// the router passes the request URL in that slot.
//
// The warm spends one Images fetch per cold URL, up to WARM_MAX_URLS of them,
// in whatever invocation called this. From the probe
// that invocation is the cron tick cronEnrichTracks runs in, so after a playlist
// swap (every URL new, every URL cold) the warm spent the tick's 50 subrequests
// before enrichment could, and enrichment's ledger could not see it. Measured on
// the 2026-09-27 15:07 tick: `outcome: exception`, 14 x "Too many subrequests",
// 3 tracks and 6 artists stuck pending. Warming the cron's colo also bought
// nothing, since the warm exists for the colo about to serve a hover.
export function handleRnTracksHtml(request, env, ctx) {
  return rnTracksHtml(request, env, ctx, { warm: true });
}

export async function rnTracksHtml(request, env, ctx, opts: { warm: boolean }) {
  const result = await loadRnTracks(request, env, ctx);
  const res = trackResponse(result.payload, result.status, "html");
  if (ctx && result.status === 200 && opts.warm) {
    ctx.waitUntil(
      span("rn.art.warm", async (s) => {
        const { warmed, already, untransformed, failed, skipped, spent } = await warmArtCache(result.payload, request, env, ctx);
        // EVERY outcome, because any one alone is ambiguous. `warmed` 0 with
        // `already` 28 is a healthy warm colo; `warmed` 0 with `already` 0 is the
        // feature not running at all, and the first version of this span could not
        // tell those apart. That is precisely how the broken guard shipped green.
        // `skipped` is what the ledger declined to start, `untransformed` the
        // Images fallback, and `failed` an upstream refusal or, if the ledger's
        // count is wrong again, the subrequest cap (gotcha 36). The five always
        // sum to the URLs considered.
        s.setAttribute("rn.art.warmed", warmed);
        s.setAttribute("rn.art.already", already);
        s.setAttribute("rn.art.untransformed", untransformed);
        s.setAttribute("rn.art.failed", failed);
        s.setAttribute("rn.art.skipped", skipped);
        s.setAttribute("budget.spent", spent);
      }).catch(() => {}),
    );
  }
  return res;
}

// The HTML representation is the row shape the homepage's tracks island
// inserts. JSON remains the machine-facing contract; HTML is the
// browser-facing hypermedia representation.
export function renderTrackListHtml(payload): Html {
  const tracks = Array.isArray(payload?.tracks) ? payload.tracks : [];
  // A failure and an empty playlist are different stories. The JSON twin keeps them
  // apart via payload.error; without this branch all three states (scrape failed,
  // no KV binding, no playlist set) serialized to a byte-identical "No tracks yet",
  // so the two representations disagreed and a client reading the fragment alone
  // was told the playlist is empty when the scrape actually broke.
  if (payload?.error) return html`<li class="np-empty">Couldn&#39;t load tracks right now. <a href="/rn">Open on Spotify</a>.</li>`;
  if (!tracks.length) return html`<li class="np-empty">No tracks yet. <a href="/rn">Open on Spotify</a>.</li>`;
  return joinHtml(
    tracks.map((t) => {
      const dur = t.duration_ms ? fmtDuration(t.duration_ms) : "";
      const artistsText = t.artists_text || (t.artists || []).map((a) => a.name).join(", ");
      return html`<li data-track-title="${t.title}" data-track-artists="${artistsText}"${artAttrs("track", t.image_url)}${
        t.duration_ms ? html` data-track-duration="${dur}"` : EMPTY
      }${t.is_explicit ? html` data-track-explicit="1"` : EMPTY}>${
        dur ? html`<span class="np-duration">${dur}</span>` : EMPTY
      }<a class="np-track-link" href="${t.song_link_url}" target="_blank" rel="noopener"><span class="np-title">${t.title}</span></a><span class="np-sep">&mdash;</span><span class="np-artist">${linkifyArtists(t.artists, artistsText)}</span>${
        t.is_explicit ? html`<span class="np-explicit">E</span>` : EMPTY
      }</li>`;
    }),
  );
}

// The Markdown representation, served at /rn.md and at /rn under
// `Accept: text/markdown`. Same three states renderTrackListHtml keeps apart,
// for the same reason: a failed scrape and an empty playlist are different
// stories, and collapsing them tells a reader the playlist is empty when it is
// the scrape that broke.
//
// No artist links. The HTML rows carry one anchor per artist because the tooltip
// island reads them; in prose that is a wall of Spotify search URLs around the
// names, which are the actual content.
export function renderTrackListMarkdown(payload, target) {
  const tracks = Array.isArray(payload?.tracks) ? payload.tracks : [];
  const name = payload?.playlist_name;
  const head = [
    `# ${name ? `Right now: ${name}` : "Right now"}`,
    "",
    "> The playlist aadhar.sh/rn redirects a browser to, scraped live from the",
    "> Spotify embed. It moves; there is no stable snapshot of it to cite.",
    "> The same payload as JSON: https://aadhar.sh/rn/tracks",
    "",
    `Playlist: <${target}>`,
    "",
  ];

  let body;
  if (payload?.error) {
    body = [`Could not load the track list right now (\`${payload.error}\`). The playlist itself is still at the URL above.`];
  } else if (!tracks.length) {
    body = ["No tracks yet."];
  } else {
    body = [`## ${tracks.length} track${tracks.length === 1 ? "" : "s"}`, ""];
    tracks.forEach((t, i) => {
      const artists = t.artists_text || (t.artists || []).map((a) => a.name).join(", ");
      const dur = t.duration_ms ? ` (${fmtDuration(t.duration_ms)})` : "";
      const explicit = t.is_explicit ? " [E]" : "";
      const link = t.song_link_url || t.spotify_url;
      const title = link ? `[${mdText(t.title)}](${link})` : mdText(t.title);
      body.push(`${i + 1}. ${title}${artists ? ` · ${mdText(artists)}` : ""}${dur}${explicit}`);
    });
  }

  return [...head, ...body, "", "Source: https://aadhar.sh/rn"].join("\n") + "\n";
}

// Titles and artist names are arbitrary third-party strings, so the four
// characters that would otherwise turn one into emphasis, a link, or a heading
// are escaped. Not esc(): this is not HTML, and entity-encoding here
// would put `&amp;` in front of a reader.
const mdText = (s) => String(s ?? "").replace(/([\\`*_[\]])/g, "\\$1");

// `/rn.md` is the URL form, for a client that cannot set an Accept header. It is
// the cacheable representation of the pair (the negotiated /rn response is
// no-store, because the edge keys on URL and not on Accept), and it rides the
// same SWR payload, so answering it costs a KV read.
export async function handleRnMarkdown(request, env, ctx, url = new URL(request.url)) {
  const [result, target] = await Promise.all([loadRnTracks(request, env, ctx), playlistUrl(env)]);
  const negotiated = wantsMarkdown(request) && !url.pathname.endsWith(".md");
  // Record<string, string> because `vary` is added conditionally below. A bare
  // literal freezes the key set at the three declared here.
  const headers: Record<string, string> = {
    "content-type": "text/markdown; charset=utf-8",
    "cache-control": negotiated ? "no-store, must-revalidate" : "public, max-age=300, s-maxage=600",
    "x-content-type-options": "nosniff",
  };
  if (negotiated) headers.vary = "accept";
  return new Response(renderTrackListMarkdown(result.payload, target), {
    // 200 even on a failed scrape: the response says so in prose, and the useful
    // half of it (which playlist, where to open it) is still true. /rn/tracks
    // keeps the 502 for machines reading the status.
    status: 200,
    headers,
  });
}

function linkifyArtists(artists, fallbackText): Html {
  if (Array.isArray(artists) && artists.length) {
    return joinHtml(
      artists.map((a) => {
        const href = a.spotify_url || `https://open.spotify.com/search/${encodeURIComponent(a.name)}/artists`;
        return html`<a class="np-artist-link" href="${href}" target="_blank" rel="noopener" data-artist-name="${a.name}"${artAttrs("artist", a.image_url)}>${a.name}</a>`;
      }),
      ", ",
    );
  }
  const raw = fallbackText || asText(artists, "");
  if (!raw) return EMPTY;
  return joinHtml(
    String(raw)
      .split(/,\s*/)
      .filter(Boolean)
      .map((name) => {
        const href = `https://open.spotify.com/search/${encodeURIComponent(name)}/artists`;
        return html`<a class="np-artist-link" href="${href}" target="_blank" rel="noopener" data-artist-name="${name}">${name}</a>`;
      }),
    ", ",
  );
}

function fmtDuration(ms) {
  const total = Math.round(ms / 1000);
  const m = Math.floor(total / 60);
  const s = String(total % 60).padStart(2, "0");
  return `${m}:${s}`;
}

// stale-while-revalidate for the playlist payload:
// `tracks:<pid>` persists with NO TTL (a visitor never
// catches an empty hole when the hour lapses), and its KV metadata carries the
// write time the freshness window is measured from. lapsed stamp, so serve
// stale now and rescrape on ctx.waitUntil. used by /rn/tracks, /rn.md, the
// terminal and the MCP tools, so whichever gets hit keeps the payload warm.
export async function getTracksSWR(env, ctx, pid, opts: { buildOnMiss?: boolean } = {}) {
  // cacheTtl 1800: this is the homepage's slowest TTFB-gating read (204ms cold on
  // 2026-07-27), and the key is write-rarely by construction. A playlist swap
  // mints a whole new `tracks:<pid>` key, so a rollover never waits on this one
  // going stale. The half hour is only spendable because the one manual bust
  // (/rn/tracks?bust=) is a convenience: it clears the colo that served it right
  // away, and every other colo catches up as its own cacheTtl lapses.
  return swrKV(env, ctx, `tracks:${pid}`, RN_TRACKS_TTL, () => scrapePlaylistTracks(pid, env, ctx), {
    cacheTtl: 1800,
    buildOnMiss: opts.buildOnMiss === true,
    isValid: (p) => p && Array.isArray(p.tracks),
    shouldStore: (p) => p && Array.isArray(p.tracks) && p.tracks.length > 0,
  });
}

// Traced phase by phase (rn.scrape.playlist, rn.scrape.meta). It runs only on a
// cold SWR miss or a manual bust, so it is both rare and the thing you want the
// receipt for when a homepage fragment takes seconds. Each phase's fetches are
// auto-instrumented as children of its span.
export async function scrapePlaylistTracks(playlistId, env, ctx) {
  // tier 1: playlist embed → ordered track list. The stored meta map is read
  // beside it, since neither needs the other, so a cold build waits on one
  // round trip instead of the embed and then the KV read.
  const [playlistEntity, meta] = await Promise.all([
    span("rn.scrape.playlist", () => scrapeSpotifyEmbed(`playlist/${playlistId}`, env), { "rn.playlist_id": playlistId }),
    span("rn.scrape.meta", async (s) => {
      let known: Record<string, StoredTrackMeta> = {};
      try {
        known = readTrackMeta(await env?.RN_KV?.get(TRACK_META_KEY, "json"));
      } catch {
        /* a missing map means every cover is pending, never an error */
      }
      s.setAttribute("rn.meta_known", Object.keys(known).length);
      return known;
    }),
  ]);
  const trackList = Array.isArray(playlistEntity.trackList) ? playlistEntity.trackList : [];

  const baseTracks = trackList
    .filter((t) => asText(t?.uri, "").startsWith("spotify:track:"))
    .map((t) => {
      const id = t.uri.slice("spotify:track:".length);
      return {
        id,
        title: t.title || "",
        artists_text: t.subtitle || "", // raw "A, B" string kept for back-compat
        spotify_url: `https://open.spotify.com/track/${id}`,
        song_link_url: `https://song.link/s/${id}`,
        duration_ms: asNumber(t.duration),
        preview_url: t.audioPreview?.url || null,
        is_explicit: !!t.isExplicit,
      };
    });

  // tier 2 (covers) and tier 3 (artist photos) USED TO RUN HERE, one signed
  // fetch per track and per artist, inline. That is what this function no
  // longer does, and the reason is a hard platform ceiling rather than taste:
  // Workers Free allows 50 subrequests and 10ms of CPU per invocation, and one
  // cold scrape of a 21-track playlist spends ~67 subrequests. It had been
  // failing every one of those 21 track embeds and writing the result as a
  // payload full of nulls, which renders as a tracklist whose album art has
  // quietly stopped appearing. See cronEnrichTracks below.
  //
  // What is left inline is ONE fetch and ONE KV read, so a cold build is ~7
  // subrequests and comfortably inside both budgets.
  const tracks = baseTracks.map((t) => withTrackMeta(t, meta[t.id]));
  return {
    playlist_id: playlistId,
    playlist_name: playlistEntity.name || "rn",
    tracks,
    fetched_at: new Date().toISOString(),
  };
}

// The one place a stored meta entry becomes a rendered track. Both the inline
// build and the cron go through it, so a shape change cannot land in one and
// miss the other.
function withTrackMeta(track, meta) {
  return {
    ...track,
    image_url: meta?.image_url || null,
    // `checked` is enrichment bookkeeping (see cronEnrichTracks), so it stays
    // in the map and out of the payload /rn/tracks serves.
    artists: Array.isArray(meta?.artists) ? meta.artists.map(({ checked: _checked, ...a }) => a) : [],
  };
}

// ── the enrichment pass (cron) ───────────────────────────────────────
//
// Covers and artist photos are HOVER-ONLY: the tracklist itself renders from
// tier 1 alone. So filling them in over a few ticks costs a visitor nothing,
// where doing it inline cost them everything, because the invocation died and
// took the covers with it.
//
// Budgets are per RUN and deliberately small. Worst case per tick is 3 KV reads
// + 6 track embeds + 6 artist embeds + 6 artist writes + 2 writes at the end
// (the map and the payload, each skipped when unchanged) = 23 subrequests,
// against a cap of 50. Raise these ONLY with that arithmetic redone: the cap
// counts KV operations, which is the part that is easy to forget and is how the
// inline version got to 67.
//
// Two of those three reads are BULK reads, which is why 6 artist reads left the
// sum (see kvBulkJson). The 6 subrequests that frees are deliberately NOT spent
// here: `budget.spent` on the rn.enrich span is what says whether the saving is
// real, and a raised budget on the strength of a sum nobody has measured is the
// exact shape of the 67.
//
// That arithmetic is now also CHECKED AT RUNTIME rather than only reasoned
// about here, against a ledger from lib/budget.ts. A comment doing this sum is
// exactly what was in place when the inline version reached 67, since the sum
// was right and the code had moved. The ledger cannot see subrequests nobody
// routes through it either, which is what `budget.overrun` is for: the platform
// refusing while the count shows headroom means this comment is wrong again.
const TRACK_META_KEY = "trackmeta:v1";
const ENRICH_TRACK_BUDGET = 6;
const ENRICH_ARTIST_BUDGET = 6;
// Held back for the 2 writes a tick can end on, plus slack. A tick that
// spends its last subrequest cannot save the work it just did, so the failure
// lands on the one call whose whole job is making the tick worth having.
const ENRICH_BUDGET_RESERVE = 4;
// How long an entry survives without being seen in the live playlist. It exists
// to bound the map rather than to keep it tight, so it is deliberately far
// longer than any plausible upstream wobble: see the prune block for what a
// short window cost. A playlist swap leaves ~21 dead entries for 30 days.
const TRACK_META_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
// How old a live entry's `seen` gets before a tick restamps it. Restamping on
// every tick made the map differ every time, so it was written 48 times a day
// to say nothing. The cost of a day: a track that leaves the playlist can age
// out up to a day sooner.
const TRACK_META_RESTAMP_MS = 24 * 60 * 60 * 1000;

// The stored shape under TRACK_META_KEY, one entry per track id. `checked` and
// `seen` are the cron's bookkeeping, absent on entries older deploys wrote.
type StoredArtist = { id: string; name: string; spotify_url: string; image_url: string | null; checked?: number };
type StoredTrackMeta = { image_url: string | null; artists: StoredArtist[]; seen?: number };

/** Parse the stored map, dropping any entry an older deploy shaped differently. */
function readTrackMeta(raw: unknown): Record<string, StoredTrackMeta> {
  const out: Record<string, StoredTrackMeta> = {};
  for (const [id, value] of Object.entries(asRecord(raw) ?? {})) {
    const m = asRecord(value);
    if (!m) continue;
    const entry: StoredTrackMeta = { image_url: asText(m.image_url), artists: asList(m.artists).flatMap(readStoredArtist) };
    const seen = asNumber(m.seen);
    if (seen !== null) entry.seen = seen;
    out[id] = entry;
  }
  return out;
}

function readStoredArtist(raw: unknown): StoredArtist[] {
  const a = asRecord(raw);
  const id = asText(a?.id);
  if (!a || id === null) return [];
  const artist: StoredArtist = {
    id,
    name: asText(a.name, ""),
    spotify_url: asText(a.spotify_url, `https://open.spotify.com/artist/${id}`),
    image_url: asText(a.image_url),
  };
  const checked = asNumber(a.checked);
  if (checked !== null) artist.checked = checked;
  return [artist];
}

// Parse one track embed into the stored shape. Artist images are left null and
// filled by the artist pass, which is a separate budget.
function trackMetaFromEntity(e): StoredTrackMeta {
  return {
    image_url: canonicalArtUrl(e?.visualIdentity?.image?.[0]?.url || null),
    artists: Array.isArray(e?.artists)
      ? e.artists
          .filter((a) => asText(a?.uri, "").startsWith("spotify:artist:"))
          .map((a) => {
            const id = a.uri.slice("spotify:artist:".length);
            return {
              id,
              name: a.name || "",
              spotify_url: `https://open.spotify.com/artist/${id}`,
              image_url: null,
            };
          })
      : [],
  };
}

// ONE bulk read is ONE subrequest, whatever the key count, and that is the whole
// reason this exists instead of a Promise.all of gets. Cloudflare's KV "Read
// key-value pairs" reference says so under "Requesting more keys per Worker
// invocation with bulk requests": up to 100 keys per call, and "These count as a
// single operation against the 1,000 operation limit". That figure is the
// ceiling in its PAID form; Free is the same counter at 50, which is the one
// SUBREQUEST_CAP_FREE holds.
//
// So the ledger is charged for the CALL rather than for the keys, and the charge
// lives in here because per-key is what the next edit reaches for by reflex.
// Both callers stay far under 100 by their own budgets: two keys at the setup
// read, at most ENRICH_ARTIST_BUDGET at the artist read.
//
// `json` is not a default anyone may widen. The bulk form supports `text` and
// `json` alone; `arrayBuffer` and `stream` are documented as unsupported and
// want individual gets under Promise.all instead. Errors are left to the caller,
// since the two call sites want opposite things from a read that fails.
function kvBulkJson(env, budget, keys) {
  budget.charge(1);
  return env.RN_KV.get(keys, "json");
}

// The same single-call read, answering { value, metadata } per key. The setup
// read needs the payload's swrKV stamp so its write can put it back.
function kvBulkJsonWithMetadata(env, budget, keys) {
  budget.charge(1);
  return env.RN_KV.getWithMetadata(keys, "json");
}

export async function cronEnrichTracks(env, ctx) {
  if (!env?.RN_KV) return { ok: false, reason: "no_kv_binding" };

  return span("rn.enrich", async (s) => {
    // no cacheTtl on purpose: a cron tick is off the request path, so it has no
    // latency to save, and it is the job that would spend a whole cycle enriching
    // the playlist someone just swapped away from.
    const playlistId = await readPlaylistId(env, { fresh: true });
    if (!playlistId) {
      s.setAttribute("rn.outcome", "no_playlist_set");
      return { ok: false, reason: "no_playlist_set" };
    }
    // The invocation's subrequest allowance, threaded through both fan-outs
    // below. The reserve is for the KV writes at the end: a tick that spends
    // its last subrequest cannot record what it did, and the write that saves
    // this pass's work is the one that would fail.
    const budget = createBudget(SUBREQUEST_CAP_FREE, { reserve: ENRICH_BUDGET_RESERVE });
    let capped = false;

    const cacheKey = `tracks:${playlistId}`;
    // Both setup keys in one read. A key with nothing behind it comes back as
    // null, which is the answer a single get gave, so `no_payload` below is
    // unchanged.
    const setup = await kvBulkJsonWithMetadata(env, budget, [cacheKey, TRACK_META_KEY]);
    const payload = setup.get(cacheKey)?.value;
    const payloadStamp = setup.get(cacheKey)?.metadata;
    const storedMeta = setup.get(TRACK_META_KEY)?.value;
    if (!payload || !Array.isArray(payload.tracks) || payload.tracks.length === 0) {
      // nothing has built the playlist yet; the SWR path owns that, not this.
      s.setAttribute("rn.outcome", "no_payload");
      return { ok: false, reason: "no_payload" };
    }

    const meta = readTrackMeta(storedMeta);
    const live: string[] = payload.tracks.map((t) => t.id).filter(Boolean);

    // PRUNE BY AGE, never by absence from one read. The first version of this
    // deleted any entry missing from `payload.tracks`, which treats a single
    // upstream read as ground truth for deletion, and that read can be short:
    // `shouldStore` accepts ANY non-empty payload, so one truncated playlist
    // embed from Spotify is stored as the whole tracklist and takes every cover
    // it failed to mention with it.
    //
    // It did exactly that on 2026-08-15, hours after shipping. The map went from
    // 21 entries to 6, the survivors being the first 6 in playlist order, and
    // the covers then refilled from scratch at 6 a tick. Nothing errored, because
    // a short playlist is indistinguishable from a playlist someone edited.
    //
    // Stamping `seen` and expiring on age decouples deletion from any one read.
    // A short payload now costs nothing, since absence stops being evidence, and
    // the map still cannot grow without bound: a track that genuinely leaves the
    // playlist stops being stamped and ages out. At ~21 entries against a 30-day
    // window this trades a bounded, invisible amount of staleness for never
    // dropping a cover we already paid to fetch.
    const now = Date.now();
    const liveSet = new Set(live);
    for (const id of liveSet) {
      const seen = meta[id]?.seen;
      // an unstamped entry is left to the loop below, which stamps it.
      if (seen !== undefined && now - seen >= TRACK_META_RESTAMP_MS) meta[id].seen = now;
    }
    let pruned = 0;
    for (const id of Object.keys(meta)) {
      // an entry written before this field existed is stamped rather than
      // deleted, so the upgrade cannot itself become the outage it prevents.
      const seen = meta[id].seen;
      if (seen === undefined) {
        meta[id].seen = now;
        continue;
      }
      if (now - seen > TRACK_META_MAX_AGE_MS) {
        delete meta[id];
        pruned++;
      }
    }

    const pendingTracks = live.filter((id) => !meta[id]).slice(0, ENRICH_TRACK_BUDGET);
    let trackScraped = 0,
      trackFailed = 0;
    await Promise.all(
      pendingTracks.map(async (id) => {
        // Charged at DISPATCH, not on success: the subrequest is spent the moment
        // the fetch goes out, whether or not it comes back.
        budget.charge(1);
        try {
          meta[id] = trackMetaFromEntity(await scrapeSpotifyEmbed(`track/${id}`, env));
          trackScraped++;
        } catch (e) {
          // THE LINE THIS WHOLE LEDGER EXISTS FOR. This was `catch { trackFailed++ }`,
          // and on 2026-08-15 a 21-track scrape crossed the 50-subrequest ceiling
          // and threw into it once per remaining track. That reported 15 upstream
          // failures over a payload of nulls, twice, and both times it was read as
          // Spotify being flaky. A ceiling is never this track's fault.
          if (budget.fault(e) === "cap") capped = true;
          else trackFailed++; // stays pending, retried next tick
        }
      }),
    );

    // Artists on the LIVE tracks, including ones added before this tick: an
    // artist whose photo failed last tick is pending until it lands, and it is
    // the same bounded budget either way.
    //
    // Two things keep a slot from being spent on an answer we already have.
    // Only live tracks are walked, because the map keeps a swapped-out
    // playlist's entries for 30 days, and on 2026-09-27 24 of 38 entries were
    // stale and their artists were taking slots ahead of the live ones. And an
    // artist Spotify has NO photo for is marked `checked` once read: its image
    // stays null, so `!a.image_url` alone made `scarletchoir` pending forever
    // and cost one of the 6 slots on every tick. The mark lapses on the artist
    // cache's own TTL, so an artist who uploads a photo is read again.
    const pendingArtists = new Map();
    for (const id of liveSet) {
      for (const a of meta[id]?.artists || []) {
        const checked = asNumber(a.checked);
        const settled = a.image_url || (checked !== null && now - checked < ARTIST_KV_TTL * 1000);
        if (!settled && !pendingArtists.has(a.id)) pendingArtists.set(a.id, a.name || "");
        if (pendingArtists.size >= ENRICH_ARTIST_BUDGET) break;
      }
      if (pendingArtists.size >= ENRICH_ARTIST_BUDGET) break;
    }

    const resolved = new Map();
    let artistCached = 0,
      artistScraped = 0,
      artistFailed = 0;

    // A KV read is a subrequest too, which is the half of this ceiling everyone
    // forgets: the outage that started all this spent 37 fetches and 30 KV
    // operations against a limit of 50, and only the fetches were ever counted.
    // So the whole pending set is read in ONE call rather than one per artist,
    // which is 1 subrequest where it used to be up to ENRICH_ARTIST_BUDGET.
    const artistIds = [...pendingArtists.keys()];
    const artistKey = (id) => `artist:${id}`;
    let cachedArtists: Map<string, unknown> | null = null;
    try {
      if (artistIds.length > 0) cachedArtists = await kvBulkJson(env, budget, artistIds.map(artistKey));
    } catch (e) {
      // A read that fails leaves every artist pending and the scrape below is
      // the fallback it always was. What changed is that one failure now costs
      // the whole batch its cache hit rather than one artist, which is still
      // cheaper than the shape it replaced: 1 read + N scrapes against N + N.
      if (budget.fault(e) === "cap") capped = true;
    }

    const toScrape: string[] = [];
    for (const id of artistIds) {
      // `?.` covers the no-read and failed-read paths with the miss path, since
      // all three mean the same thing here: this artist is still pending.
      const hit = asRecord(cachedArtists?.get(artistKey(id)));
      if (!hit) {
        toScrape.push(id);
        continue;
      }
      artistCached++;
      resolved.set(id, { name: asText(hit.name, ""), image_url: asText(hit.image_url) });
    }

    await Promise.all(
      toScrape.map(async (id) => {
        const key = artistKey(id);
        budget.charge(1);
        try {
          const e = await scrapeSpotifyEmbed(`artist/${id}`, env);
          artistScraped++;
          // 320px: the tooltip renders at 120x120 (luna.css pins
          // .xp-tooltip .cover.album to exactly that), so a 2x display wants 240
          // and 320 is the smallest Spotify tier that clears it without paying
          // the 640px hero weight. The tier DOWN is 160, which goes soft on
          // retina, so there is no cheaper correct answer among Spotify's sizes.
          const imgs = Array.isArray(e?.visualIdentity?.image) ? e.visualIdentity.image : [];
          const pick = imgs.find((i) => i.maxWidth === 320) || imgs.find((i) => i.maxWidth === 160) || imgs[0] || null;
          const rec = { name: e?.name || "", image_url: canonicalArtUrl(pick?.url || null) };
          resolved.set(id, rec);
          if (ctx) ctx.waitUntil(env.RN_KV.put(key, JSON.stringify(rec), { expirationTtl: ARTIST_KV_TTL }));
        } catch (e) {
          if (budget.fault(e) === "cap") capped = true;
          else artistFailed++;
        }
      }),
    );

    for (const id of Object.keys(meta)) {
      meta[id].artists = (meta[id].artists || []).map((a) => {
        const hit = resolved.get(a.id);
        return hit ? { ...a, image_url: hit.image_url || null, name: a.name || hit.name, checked: now } : a;
      });
    }

    // Write the map, then re-project the payload through it so the change is
    // visible without waiting for the SWR sentinel to lapse. The payload write
    // deliberately leaves `fetched_at` alone: it names when the PLAYLIST was
    // read, and this pass did not read it. The swrKV stamp in metadata says the
    // same thing and goes back unchanged, since a put without metadata clears
    // it and swrKV reads a missing stamp as stale (a re-scrape per tick).
    //
    // Each is written only when it moved. Over 6.5 days to 2026-12-26, 310 of
    // 312 ticks changed nothing, and these 2 puts were 51% of the namespace's
    // writes against Workers Free's 1,000 a day. The map is compared with what
    // was STORED rather than with readTrackMeta's copy of it, so a malformed
    // entry that parse dropped still leaves KV.
    //
    // No compare-and-set exists in KV, so on a tick that does write the
    // payload, an SWR refresh landing between the read above and this put gets
    // overwritten. The older bytes carry their own older stamp, so they read
    // fresh no longer than they would have anyway.
    const next = { ...payload, tracks: payload.tracks.map((t) => withTrackMeta(t, meta[t.id])) };
    const metaJson = JSON.stringify(meta);
    const nextJson = JSON.stringify(next);
    const writes: Promise<void>[] = [];
    if (metaJson !== JSON.stringify(storedMeta)) writes.push(env.RN_KV.put(TRACK_META_KEY, metaJson));
    if (nextJson !== JSON.stringify(payload)) writes.push(env.RN_KV.put(cacheKey, nextJson, payloadStamp ? { metadata: payloadStamp } : undefined));
    budget.charge(writes.length);
    await Promise.all(writes);

    const covered = live.filter((id) => meta[id]?.image_url).length;
    s.setAttribute("rn.tracks_total", live.length);
    s.setAttribute("rn.tracks_covered", covered);
    s.setAttribute("rn.track_scraped", trackScraped);
    s.setAttribute("rn.track_failed", trackFailed);
    s.setAttribute("rn.artists_cached", artistCached);
    s.setAttribute("rn.artists_scraped", artistScraped);
    s.setAttribute("rn.artists_failed", artistFailed);
    s.setAttribute("rn.meta_pruned", pruned);
    // the number to alert on: covers still missing after a tick. It should walk
    // to 0 within ceil(tracks / ENRICH_TRACK_BUDGET) runs of a stable playlist.
    s.setAttribute("rn.covers_pending", live.length - covered);
    // What the pending number could not say on its own. A tick that stalls
    // because the platform refused looks exactly like one that stalled because
    // Spotify was down, and that ambiguity is what let this outage run twice.
    // `budget.overrun` is the sharper of the two: it means the ceiling arrived
    // while this ledger still showed headroom, so something in the invocation is
    // spending subrequests nothing here counts.
    s.setAttribute("rn.capped", capped);
    recordBudget(s, budget);
    return { ok: true, total: live.length, covered, pending: live.length - covered };
  });
}

// shared Spotify embed scraper. fetches https://open.spotify.com/embed/<kind>/<id>
// where kind is "playlist" | "track" | "artist", parses the SSR'd __NEXT_DATA__
// blob, and returns the top-level entity. used by tier 1 (scrapePlaylistTracks)
// and tiers 2-3 (cronEnrichTracks), both above.
// cf.cacheTtl gives us automatic Cloudflare edge caching per URL so concurrent
// playlist refreshes don't multiply the upstream load.
//
// retry behavior: a small fraction of track embeds were returning HTML that
// parses but lacks visualIdentity/artists (Spotify treating CF egress IPs
// differently? regional A/B test? unclear). worse, the bad response gets
// cached at the CF edge for 24h because of cacheEverything+cacheTtl below,
// so the bad state sticks across worker invocations. on a failed extraction
// (parse error OR missing both visualIdentity and artists), retry once
// with cacheTtl: 0 + a cache-busting query param to force a fresh fetch.
export async function scrapeSpotifyEmbed(kindAndId, env) {
  // The playlist embed is the one upstream document that changes, and the 24h
  // edge cache below once fed every rebuild a day-old listing (a new track took
  // a day to appear no matter how often the sentinel lapsed). Playlist fetches
  // now always bypass the CF cache; they only fire on rebuilds (~1/hour), so
  // Spotify sees no extra load. Track and artist embeds are near-immutable and
  // keep the 24h cache.
  const isPlaylist = kindAndId.startsWith("playlist/");
  const tryOnce = async (bustCache) => {
    const fresh = bustCache || isPlaylist;
    const qs = fresh ? `?_t=${Date.now()}` : "";
    // signedFetch adds the required Web Bot Auth signature (RFC 9421), so a
    // plain fetch can never accidentally put the AadharshBot UA on the wire.
    const res = await signedFetch(`https://open.spotify.com/embed/${kindAndId}${qs}`, env || {}, {
      // Owner-approved RN exception: preserve the signed bot identity, but do
      // not apply Spotify's crawl policy to these public playlist/art lookups.
      // signedFetch confines it to the three embed URL shapes on every hop.
      robots: "spotify-embed",
      // 5s deadline. cronEnrichTracks fans these embeds out under Promise.all,
      // and one stuck fetch would hang its whole branch. A timeout throws into
      // the same empty-entity path any embed failure already takes.
      signal: AbortSignal.timeout(5000),
      cf: fresh
        ? { cacheTtl: 0, cacheEverything: false } // bypass CF cache (retry + every playlist fetch)
        : { cacheTtl: 86400, cacheEverything: true }, // 24h CF edge cache (track/artist embeds)
    });
    if (!res.ok) throw new Error(`embed ${kindAndId}: ${res.status}`);
    const html = await res.text();
    const m = html.match(/<script[^>]*id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/);
    if (!m) throw new Error(`no __NEXT_DATA__ in ${kindAndId}`);
    const data = JSON.parse(m[1]);
    return data?.props?.pageProps?.state?.data?.entity || {};
  };

  // first attempt: normal CF-cached path
  let entity = null;
  try {
    entity = await tryOnce(false);
  } catch (_e) {
    // fall through to retry
  }

  // if the entity is empty-ish on a track / artist fetch (no name AND no
  // visualIdentity), it's almost certainly a bad cached response — retry
  // once bypassing CF's edge cache. cheap to test, expensive to be wrong.
  const looksEmpty =
    !entity ||
    (!entity.name &&
      !entity.visualIdentity &&
      !(Array.isArray(entity.artists) && entity.artists.length) &&
      !(Array.isArray(entity.trackList) && entity.trackList.length));
  if (looksEmpty) {
    entity = await tryOnce(true);
  }
  return entity || {};
}

// ── /rn/admin handler ───────────────────────────────────────────────
// renders the bookmark-friendly form. requires ?secret=<RN_BUST_SECRET>.
// the form posts to /rn/set so the actual write logic stays in one place.
export async function handleRnAdmin(request, env, _ctx?, url = new URL(request.url)) {
  const secret = url.searchParams.get("secret") || "";

  if (!(await secretMatches(secret, env.RN_BUST_SECRET))) {
    return setPage(403, "denied", "wrong secret. check the bookmark.");
  }

  // show current target so you can tell at a glance what /rn points to. No
  // cacheTtl here, unlike the request-path reads: this line is the confirmation
  // that a swap landed, and a colo-cached answer would show you the playlist you
  // just replaced.
  let current = "(empty — using fallback)";
  if (env.RN_KV) {
    const id = await env.RN_KV.get("playlist-id");
    if (id) current = `<a href="https://open.spotify.com/playlist/${esc(id)}" target="_blank" rel="noopener">open.spotify.com/playlist/${esc(id)}</a>`;
  }

  const body = `
    <p><strong>Currently:</strong><br>${current}</p>
    <form method="POST" action="/rn/set" autocomplete="off" style="margin-top:14px">
      <input type="hidden" name="secret" value="${esc(secret)}">
      <label for="u" style="display:block;font-weight:bold;color:var(--blue-40);margin-bottom:4px">New playlist URL:</label>
      <input id="u" name="url" type="text" placeholder="https://open.spotify.com/playlist/..." autofocus class="xp-input" style="font-family:var(--font-mono)">
      <p style="margin-top:10px">
        <button type="submit" class="xp-button default">
          Update /rn
        </button>
      </p>
    </form>
    <p style="margin-top:18px;color:var(--ink-dim);font-size:var(--text-sm)">
      <em>Tip:</em> on Spotify desktop, right-click the playlist &rarr; Share &rarr;
      Copy link to playlist, then paste here.
    </p>`;
  return setPage(200, "update /rn", body);
}

// ── /rn/set handler ─────────────────────────────────────────────────
// the actual write endpoint. accepts inputs from three places:
//   GET  /rn/set?secret=...&url=...   (shortcuts, bookmarks, curl)
//   POST /rn/set  with secret+url in form-encoded body  (the admin form)
//   POST /rn/set  with secret+url as JSON               (programmatic)
// returns the same tiny period-correct confirmation page in all cases.
export async function handleRnSet(request, env, _ctx?, url = new URL(request.url)) {
  const params = await readParams(request, url);
  const secret = params.get("secret") || "";
  const target = params.get("url") || "";

  if (!(await secretMatches(secret, env.RN_BUST_SECRET))) {
    return setPage(403, "denied", "wrong secret. check the bookmark.");
  }

  // accept either a full open.spotify.com URL, a spotify: URI, or a bare id.
  const m =
    target.match(/^spotify:playlist:([0-9A-Za-z]{22})$/) ||
    target.match(/open\.spotify\.com\/playlist\/([0-9A-Za-z]{22})/) ||
    target.match(/^([0-9A-Za-z]{22})$/);
  if (!m) {
    return setPage(400, "bad url", "couldn't find a 22-character playlist id in <code>" + esc(target) + "</code>.");
  }
  const id = m[1];

  if (!env.RN_KV) {
    return setPage(500, "no kv binding", "the worker can't see RN_KV — bind it in cloudflare.config.ts.");
  }
  // The request-path readers hold this id for PLAYLIST_ID_CACHE_TTL, so a swap
  // takes up to 15 minutes to reach every colo. The confirmation below names the
  // new id from the URL you submitted rather than from KV, so it is true the
  // instant this write returns.
  await env.RN_KV.put("playlist-id", id);

  return setPage(
    200,
    "updated",
    `<code>/rn</code> now points to <a href="https://open.spotify.com/playlist/${esc(id)}" target="_blank" rel="noopener">open.spotify.com/playlist/${esc(id)}</a>.<br>` +
      `<small><a href="/rn/admin?secret=${esc(secret)}">&larr; back to admin</a></small>`,
  );
}

// gather params from query string, form body, or JSON body — query wins ties.
export async function readParams(request, url) {
  const out = new URLSearchParams(url.searchParams);
  if (request.method === "POST") {
    const ct = (request.headers.get("content-type") || "").toLowerCase();
    const capped = await cappedRequestBody(request);
    if (!capped) return out;
    try {
      if (ct.startsWith("application/x-www-form-urlencoded")) {
        const body = await capped.text();
        for (const [k, v] of new URLSearchParams(body)) {
          if (!out.has(k)) out.set(k, v);
        }
      } else if (ct.startsWith("application/json")) {
        const data = asRecord(await capped.json()) ?? {};
        for (const k of Object.keys(data)) {
          if (!out.has(k)) out.set(k, String(data[k]));
        }
      }
    } catch {
      // A body that won't parse adds no params; the query string still counts.
    }
  }
  return out;
}

export function setPage(status, title, bodyHtml) {
  const pageTitle = `aadhar.sh/rn/set/${title}`;
  return lunaPage({
    status,
    title: pageTitle,
    path: pageTitle,
    width: 520,
    robots: "noindex",
    css: `
  h1 { font-size: 16pt; margin: 0 0 8px; }
  a:link    { color: var(--link); text-decoration: underline; }
  a:visited { color: var(--link-visited); }
  a:hover   { color: var(--link-hover); }
  code { font-family: var(--font-mono); background: oklch(96.72% 0 0); padding: 0 3px; border: 1px solid var(--grey-88); }
`,
    body: unsafeHtml(`
    <h1>${esc(title)}</h1>
    <p>${bodyHtml}</p>
    <p><small>&larr; <a href="/">aadhar.sh</a></small></p>
`),
    cache: "no-store",
    headers: {
      "x-robots-tag": "noindex",
    },
  });
}
