import { isCanonicalHost } from "./const.ts";
import { wantsMarkdown } from "./http.ts";
import { ogVideoFor } from "./og-video.ts";
import { CACHEABLE_PREFIXES } from "../routes.ts";

// lib/cache.ts: the worker's caching kit, one primitive surface where four
// hand-rolled dialects used to drift apart.
//
//   swrKV: a persistent KV value carrying its own freshness stamp in KV
//   METADATA. Stale serves instantly, the rebuild rides ctx.waitUntil, and only a
//   true cold miss builds inline. Callers pass validity guards because a
//   transient empty rebuild must never wipe a good stale value; two of the four
//   old copies allowed exactly that.
//
//   The stamp lives in metadata (since 2026-08-27; it was a second ":fresh" key
//   before) because metadata travels with the value on the read that was already
//   happening: one KV read per lookup instead of two and one write per rebuild
//   instead of two, for a number that occupies about 20 of metadata's 1024 bytes.
//
//   cachedRender: a local caches.default fallback for rendered shells whose bytes
//   are static-shaped. Production's named CachedPages entrypoint now sits in
//   front of these routes, so a Workers Cache hit skips the worker entirely;
//   this fallback still covers local dev, internal self-dispatch, and a miss
//   where the per-colo response is already warm.

type SwrOptions<T> = {
  type?: "text" | "json" | "arrayBuffer" | "stream";
  isValid?: (value: T | null) => boolean;
  shouldStore?: (value: T | null) => boolean;
  buildOnMiss?: boolean;
  cacheTtl?: number;
  /** Rebuild now and wait for it, whatever the stamp says: an owner's ?bust=. */
  bust?: boolean;
};

// An entry with no metadata reads as STALE on purpose: it serves instantly and
// rebuilds once behind the response, which is what writes the first stamp.
// Reading absence as fresh would be the unsafe half of the same guess, since
// "written seconds ago" and "written by something that never stamps" are the
// same observation from here. The cost is one background rebuild per such key.
function isStampFresh(metadata, ttl) {
  const written = Number(metadata && metadata.t);
  return Number.isFinite(written) && Date.now() - written < ttl * 1000;
}

// opts.cacheTtl (seconds, KV floor 30) keeps the value cached at the colo that
// read it. Without it KV's default is 60s, and this site's traffic is thin
// enough that most real visits are the first at their colo in over a minute, so
// they pay the central-store round trip: 120-200ms against a colo-local 3-5ms.
// Measured on the homepage 2026-07-27 (manifest 126ms / counter 149ms /
// tracks 204ms cold, versus 3-5ms each once warm).
//
// Two things follow from it, and both are the caller's call to price:
//   - a write or delete from ANOTHER colo stays invisible here for up to
//     cacheTtl, so a manual `wrangler kv key delete` bust lands late. Callers
//     that document a bust step keep this short.
//   - the stamp is part of the value's own entry, so the two cannot be cached
//     independently and cannot disagree. The stamp is an absolute time
//     describing exactly the bytes it arrived with, so no colo reads a value
//     as fresher than ttl. What is left is plain cacheTtl cost: a
//     colo serves a value up to cacheTtl older than central's newest and can
//     fire an extra background rebuild or two until its own copy refreshes.
//     Bounded, and it never touches the response.
export async function swrKV<T>(env, ctx, key, ttl, buildFn: () => T | Promise<T>, opts: SwrOptions<T> = {}): Promise<T | null> {
  const kv = env && env.RN_KV;
  const type = opts.type || "json";
  const isValid = opts.isValid || ((value) => value !== null && value !== undefined);
  const shouldStore = opts.shouldStore || isValid;
  const buildOnMiss = opts.buildOnMiss !== false;
  const cacheTtl = opts.cacheTtl;

  const store = async (value: T) => {
    if (!kv || !shouldStore(value)) return value;
    const body = type === "json" ? JSON.stringify(value) : value;
    // The stamp is the write time rather than an expiry, so ttl stays the
    // READER's parameter: changing it at a caller takes effect on the entries
    // already in KV instead of waiting for each one to be rewritten.
    await kv.put(key, body, { metadata: { t: Date.now() } });
    return value;
  };

  if (kv) {
    let value: T | null = null,
      fresh = false;
    try {
      const read = await kv.getWithMetadata(key, cacheTtl ? { type, cacheTtl } : { type });
      value = read.value;
      fresh = isStampFresh(read.metadata, ttl);
    } catch {
      // A KV failure reads as a miss, so the caller recomputes.
    }

    if (isValid(value)) {
      // A bust replaces the value and never deletes it first. Until 2027-01-01
      // it did, so busting /reading while Curius answered 404 would have
      // dropped the only copy of the list and stored nothing in its place.
      if (opts.bust) {
        let reason: unknown = "the rebuild came back empty";
        try {
          const next = await buildFn();
          if (shouldStore(next)) {
            await store(next).catch((e: unknown) => console.error(`${key}: bust rebuilt it but couldn't store it`, e));
            return next;
          }
        } catch (e) {
          reason = e;
        }
        console.error(`${key}: bust kept the stored copy`, reason);
        return value;
      }
      if (!fresh && ctx) {
        ctx.waitUntil(
          Promise.resolve()
            .then(buildFn)
            .then(store)
            .catch(() => {}),
        );
      }
      return value;
    }
  }

  if (!buildOnMiss) return null;

  const value = await buildFn();
  if (kv && shouldStore(value)) {
    const write = store(value).catch(() => {});
    if (ctx) ctx.waitUntil(write);
    else await write;
  }
  return value;
}

// deadline: give a read a fixed budget on the render path, then ship without
// it. KV's per-colo cache is a shared LRU, so at this site's traffic a key can
// come back 100-200ms cold at ANY time (observed on the homepage 2026-07-27/28,
// including seconds after a warm read) — no cacheTtl makes that tail go away,
// because eviction isn't expiry. Racing the read caps what it can cost the
// response; the underlying promise is NOT cancelled, so a timed-out KV get
// still completes, still fires its SWR refresh, and still warms the colo for
// the next visitor. The work isn't wasted, only un-waited-for.
//
// onTimeout fires only if the budget lapses first (the timer is cleared when
// the read settles, so a 5ms read can never mark itself deadlined at 25ms).
// Callers pass a fallback distinguishable from the read's own miss value when
// they need "slow" and "absent" to behave differently downstream.
export function deadline(promise, ms, fallback, onTimeout) {
  let timer;
  return Promise.race([
    Promise.resolve(promise).finally(() => clearTimeout(timer)),
    new Promise((resolve) => {
      timer = setTimeout(() => {
        if (onTimeout) onTimeout();
        resolve(fallback);
      }, ms);
    }),
  ]);
}

// The cache key folds in the deployed worker VERSION (CF_VERSION_METADATA.id),
// so a deploy mints a fresh keyspace and every old rendered shell is orphaned at
// once — the same "a name points at exact bytes" trick the /i/ content-hashed
// images use, lifted to worker output. No purge step, no TTL wait, no manual
// bump: the old entries just age out under their own max-age. Falls back to
// "dev" when the binding is absent (local dev, preview), so nothing breaks there.
export function edgeKey(origin, keyPath, env) {
  const ver = (env && env.CF_VERSION_METADATA && env.CF_VERSION_METADATA.id) || "dev";
  return new Request(`${origin}/__ec/${encodeURIComponent(ver)}${keyPath}`, { method: "GET" });
}

// If-None-Match uses WEAK comparison for GET/HEAD. Every validator this site
// emits has a deliberately simple opaque tag, but the request may contain a
// comma-separated list or `*`, so normalize the weak prefix on both sides and
// compare each candidate. A malformed candidate is simply not a match.
export function ifNoneMatchMatches(request, etag) {
  if (!etag || (request.method !== "GET" && request.method !== "HEAD")) return false;
  const raw = request.headers.get("if-none-match");
  if (!raw) return false;
  if (raw.trim() === "*") return true;
  const weak = (s) => s.trim().replace(/^W\//i, "");
  const current = weak(etag);
  return raw.split(",").some((candidate) => weak(candidate) === current);
}

// A 304 carries the metadata needed to update the cached representation, but no
// encoded body. Keep validators, cache policy, Vary, Link, dictionary offers,
// and diagnostics; remove only headers that describe payload bytes.
export function notModifiedIfFresh(request, response) {
  const etag = response.headers.get("etag");
  if (!ifNoneMatchMatches(request, etag)) return response;
  const headers = new Headers(response.headers);
  headers.delete("content-length");
  headers.delete("content-encoding");
  headers.delete("transfer-encoding");
  // The 200 we are replacing usually wraps a live ASSETS/cache stream. Dropping the
  // Response without draining it leaves that stream unconsumed for the rest of the
  // invocation, so cancel it explicitly — same discipline as every other body we
  // decide not to serve in assets.js.
  try {
    response.body?.cancel();
  } catch {
    // Cancel only frees a body nobody reads; one already closed has nothing to free.
  }
  return new Response(null, { status: 304, headers });
}

// Worker-rendered shells have deterministic bytes but historically had no
// validator, so max-age=0 forced their complete body over the wire. Hash once
// on the cache miss, store the tagged response, and every warm revalidation can
// use the same cheap 304 path as a static asset.
export async function withWeakEtag(response) {
  if (response.status !== 200 || response.headers.has("etag")) return response;
  const bytes = await response.arrayBuffer();
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  const headers = new Headers(response.headers);
  headers.set("etag", `W/"sha256-${digest.toHex()}"`);
  headers.set("content-length", String(bytes.byteLength));
  return new Response(bytes, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

// Contract, in the order it saves you:
//   - the edge TTL is the response's own cache-control (caches.default honors
//     s-maxage, else max-age); nothing rewrites headers, so browsers see exactly
//     what the route declared.
//   - the key folds in the deploy version (edgeKey), so shipping busts every
//     shell atomically; within a version the response's max-age still bounds it.
//   - cache.put fires only on status 200, because a pinned transient 404 is the
//     poison class this site has already paid for once.
//   - the key is a path the caller names, so query variants of a
//     query-independent shell share one entry.
//   - x-edge-cache: hit|miss makes every request auditable from curl.
export async function cachedRender(
  request: Request,
  env,
  ctx: ExecutionContext | undefined,
  keyPath: string,
  renderFn: () => Response | Promise<Response>,
): Promise<Response> {
  const key = edgeKey(new URL(request.url).origin, keyPath, env);
  const cache = caches.default;

  if (request.method === "GET") {
    const hit = await cache.match(key);
    if (hit) {
      const r = new Response(hit.body, hit);
      r.headers.set("x-edge-cache", "hit");
      return notModifiedIfFresh(request, r);
    }
  }

  let resp = await renderFn();
  if (request.method === "GET" && resp.status === 200 && ctx) {
    // Hashing calls arrayBuffer(), which would otherwise consume and fully buffer
    // the only response body before the first byte reaches the visitor. Tee the
    // stream once, send the original immediately, and do the cache-only hash in
    // waitUntil. A cold miss intentionally has no validator; its next request hits
    // the tagged copy and can take the cheap 304 path.
    const cacheFill = withWeakEtag(resp.clone())
      .then((tagged) => cache.put(key, tagged))
      .catch(() => {});
    ctx.waitUntil(cacheFill);
    const out = new Response(resp.body, resp);
    out.headers.set("x-edge-cache", "miss");
    return notModifiedIfFresh(request, out);
  }
  if (request.method === "GET" && resp.status === 200) {
    resp = await withWeakEtag(resp);
  }
  return notModifiedIfFresh(request, resp);
}

// ── the Workers Cache admission test ────────────────────────────────────────────
// Which requests the default export may hand to the CachedPages entrypoint, where
// a hit answers WITHOUT running the dispatcher at all.
//
// It lives here, and is exported, so a test can reach it: on 2026-07-31 `/`
// joined the set and `Accept: text/markdown` on the homepage started coming back
// as HTML. Workers Cache keyed the URL, the HTML response carries `vary:
// accept-encoding, available-dictionary` and says nothing about `accept`, so the
// stored HTML answered a request that negotiates a different representation.
//
// ACCEPT is the first axis a cache key here cannot see: a route may answer more
// than one media type at one URL. Bailing is the right shape rather than adding
// `accept` to Vary, because browser Accept strings are high-cardinality and
// varying on them would shard the cache into near-unique entries and cost the hit
// rate the cache exists for. Markdown requests come from agents, they are rare,
// and sending them straight to the dispatcher is free.
//
// The HOST is the second axis this key cannot see, and it cost the same bug on a
// different dimension. Three hostnames reach this Worker and only one of them is
// the site: `cal.aadhar.sh` 404s every path but /coffee*, and a `*.workers.dev`
// preview is supposed to answer noindex. Both checks live in the dispatcher, and
// a cache HIT returns before the dispatcher runs, so neither was happening.
//
// MEASURED on production 2026-08-08, deliberately: GET https://aadhar.sh/reading
// twice (MISS, then HIT at age 1), then https://cal.aadhar.sh/reading — 200, HIT,
// age 1, the same 91,980-byte page, on a host whose origin answers 404 for it.
// Same object, not a second copy: /photos and /writing reported byte-identical
// `age` on both hostnames in the same second. Adding `?cb=` to any of them
// returned the real 404, which is this predicate's query-string bail sending the
// request to the dispatcher and is what makes the mechanism unambiguous.
//
// Bailing rather than varying, for the same reason as the Accept case: there is
// no Vary that would help (the Host is not a request header the cache varies on
// here), and the canonical host is the only one whose hit rate matters.
export function shouldUseWorkersCache(request, cacheablePaths, url: URL) {
  if (request.method !== "GET" && request.method !== "HEAD") return false;
  if (request.headers.has("range") || request.headers.has("if-none-match")) return false;
  // Content negotiation: any request that asks for a representation other than the
  // cached one has to reach the dispatcher. Kept as a media-type test rather than
  // "has an accept header", since every browser sends one.
  if (wantsMarkdown(request)) return false;
  // A preview fetcher that gets an og:video clip gets its own copy of the page
  // (lib/og-video.ts), so it skips the cache both ways: a hit would hand it the
  // plain document, and a miss would store its copy for everyone else. `/` is
  // the page where this bites, being the one clip page Workers Cache answers.
  if (ogVideoFor(url.pathname, request.headers.get("user-agent"))) return false;
  if (!isCanonicalHost(url.hostname)) return false;
  if (url.search) return false;
  if (cacheablePaths.has(url.pathname)) return true;
  // /writing/, /images/full/ and /images/meta/, declared on their routes in
  // routes.ts rather than listed here a second time.
  return CACHEABLE_PREFIXES.some((prefix) => url.pathname.startsWith(prefix));
}
