// lens-probes.ts — outbound fetch primitives, origin discovery cache/board,
// DNS-AID/ECH probes, bot-view sampling, and agent-door synthesis for /lens.

import { BOT_UA } from "./lib/botauth.ts";
import { CANONICAL_HOST } from "./lib/const.ts";
import { dispatchesToSelf, outboundRead } from "./lib/outbound.ts";
import { readResponseCapped } from "./lib/crawl.ts";
import { asRecord } from "./lib/parse.ts";
import { subrequestLimitIn } from "./lib/budget.ts";
import { VIEW_SAMPLE } from "./lens-walls.ts";

// hostname only, never the full URL: a span attribute is the wrong place for a
// third party's query string, which can carry their tokens and identifiers.
export function safeHost(raw) {
  try {
    return new URL(raw).hostname.toLowerCase();
  } catch {
    return undefined;
  }
}

// Combine a per-probe timeout with an optional incoming Request.signal so an
// abandoned /lens scan stops its read-only fan-out immediately while global
// request_signal_passthrough stays off for waitUntil side effects (cal, webmentions).
export function probeSignal(timeoutMs: number, parent?: AbortSignal): AbortSignal {
  return parent ? AbortSignal.any([parent, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs);
}

export async function lensFetch(targetUrl, env, signal?, accept?, opts: { postQuantum?: boolean } = {}) {
  env = env || {};
  const baseHeaders = {
    "user-agent": BOT_UA,
    "accept": accept || "text/html,application/xhtml+xml,application/xml;q=0.9,text/plain;q=0.8,*/*;q=0.7",
    "accept-language": "en-US,en;q=0.9",
  };
  // An unparseable target is a caller bug and throws, as it always has.
  if (!URL.canParse(targetUrl)) throw new TypeError("Invalid URL");
  // Self or network is lib/outbound.ts's decision. This origin dispatches
  // in-process and unsigned; anything else is signed and robots-gated per hop.
  const read = await outboundRead(targetUrl, env, {
    method: "GET",
    headers: baseHeaders,
    signal,
    identity: { as: "aadharshbot", postQuantum: opts.postQuantum },
    maxHops: 4,
  });
  if (read.ok) return read.response;
  // This function's callers catch the robots refusal as a BotPolicyError.
  if (read.reason === "robots") throw read.cause;
  return new Response(null, { status: 502, statusText: "Blocked redirect" });
}

// read a response body but stop at `max` bytes so a giant page can't blow memory.
export async function lensReadCapped(res, max) {
  const result = await readResponseCapped(res, max);
  return { text: result.text, truncated: result.truncated };
}

// The "wire" counterfactuals in the Delta lab are transport properties, not task
// stages, and both are genuinely observable — no simulation needed to tell whether
// a site already ships them.
//
// A shared compression dictionary shows up in the site's OWN response headers: a
// server that offers one sends `Use-As-Dictionary` and lists `available-dictionary`
// in `Vary` (RFC 9842), and a delta response is tagged `Content-Encoding: dcb|dcz`.
// Lens never sends `Available-Dictionary` on its identified fetch, so it won't see
// the delta encoding itself, but the OFFER (the thing folks don't tend to turn on)
// is right there in the headers it already captured.
export function lensDetectDictionary(headers) {
  const offer = headers["use-as-dictionary"] || "";
  const vary = (headers["vary"] || "").toLowerCase();
  const ce = (headers["content-encoding"] || "").toLowerCase();
  const negotiates = /available-dictionary/.test(vary);
  const deltaCoded = ce === "dcb" || ce === "dcz";
  return {
    observed: !!offer || negotiates || deltaCoded,
    offer: offer || null, // the Use-As-Dictionary match/scope, verbatim
    negotiates, // Vary advertises available-dictionary
    activeEncoding: deltaCoded ? ce : null,
  };
}

// Encrypted Client Hello lives in the HTTPS/SVCB DNS record (SvcParamKey 5, `ech`),
// not in any HTTP response, so it takes one DoH lookup. Cloudflare's DNS-JSON returns
// type-65 rdata as RFC 3597 generic form (`\# <len> <hex...>`), so read the SvcParams
// off the wire bytes and look for key 5. A presentation-form answer (`... ech="..."`)
// from some other resolver is caught as a substring fallback.
//
// RFC 3597 lets each hex word carry any even number of digits. Cloudflare happens to
// emit one byte per word, the only grouping a parseInt per word read correctly, so the
// words are joined and read as one byte string; an odd digit count is unparsed.
export function svcbHasEch(dataStr) {
  const s = String(dataStr || "").trim();
  if (/(?:^|[\s"])ech=/i.test(s)) return { ech: true, parsed: true };
  const m = s.match(/^\\#\s+\d+\s([0-9a-fA-F\s]+)$/);
  if (!m) return { ech: false, parsed: false };
  let bytes;
  try {
    bytes = Uint8Array.fromHex(m[1].replace(/\s+/g, ""));
  } catch {
    return { ech: false, parsed: false };
  }
  let i = 2; // skip 2-byte SvcPriority
  while (i < bytes.length) {
    // skip the TargetName (length-prefixed labels, 0x00-terminated)
    const l = bytes[i];
    if (l === 0) {
      i += 1;
      break;
    }
    i += 1 + l;
  }
  while (i + 4 <= bytes.length) {
    // walk SvcParams: key(2) len(2) value(len)
    const key = (bytes[i] << 8) | bytes[i + 1];
    const len = (bytes[i + 2] << 8) | bytes[i + 3];
    i += 4;
    if (key === 5) return { ech: true, parsed: true }; // SvcParamKey 5 = ech
    i += len;
  }
  return { ech: false, parsed: true };
}
export async function lensProbeEch(hostname, parentSignal?: AbortSignal) {
  if (parentSignal?.aborted) return { observed: false, recordPresent: false, parsed: false, error: "aborted" };
  const deadline = probeSignal(4500, parentSignal);
  try {
    const url = "https://cloudflare-dns.com/dns-query?name=" + encodeURIComponent(hostname) + "&type=HTTPS&do=1";
    const res = await fetch(url, { headers: { accept: "application/dns-json" }, signal: deadline, cf: { cacheTtl: 0 } });
    const body = await res.json<{ Answer?: any[]; AD?: boolean }>();
    const answers = Array.isArray(body.Answer) ? body.Answer : [];
    const https = answers.filter((a) => a.type === 65).map((a) => svcbHasEch(a.data));
    return {
      observed: https.some((r) => r.ech),
      recordPresent: https.length > 0,
      parsed: https.length === 0 || https.some((r) => r.parsed), // false only when a record exists but no answer parsed
      dnssecValidated: body.AD === true,
    };
  } catch (e) {
    return { observed: false, recordPresent: false, parsed: false, error: (e && e.message) || String(e) };
  }
}

// DNS-AID is a DNS surface, not an HTTP file. Query the three discovery names
// the scanner recognizes through Cloudflare's DNS-over-HTTPS endpoint and keep
// the result deliberately small: Lens is showing whether a door exists, not
// pretending to be a full DNS debugger.
// ── origin-level discovery, cached ────────────────────────────────────────
// The 26 probes that depend on the ORIGIN and not on which page you scanned.
//
// This is where lens's cost lived. A production trace of a 752KB page measured
// lens.inspect at 685ms, of which lens.discovery was 656 — and every byte of
// that 656ms was re-asking one host the same 26 questions it had already
// answered. Scanning a second page on the same site paid it again in full.
//
// Cached in caches.default rather than KV ON PURPOSE: KV carries a ~10K
// writes/day budget this repo is already careful with, and a scan burst would
// eat it. The Cache API is per-colo and costs nothing, which is the right trade
// for data that is cheap to re-derive on a miss.
//
// Six hours because these files change on the order of deploys, not requests,
// and a stale llms.txt is a far smaller error than a lens nobody can afford to
// run. `fresh` bypasses for a caller that needs the live answer.
//
// That reasoning holds for every origin except THIS one, where "on the order of
// deploys" is the problem rather than the justification: our own deploys are
// exactly what the TTL cannot see. discoveryScope below keys the self blob on
// the Worker version so a release invalidates it at the moment it lands.
export const DISCOVERY_TTL = 21600;
// Bodies are capped at 256KB each by lensProbe, so a pathological origin could
// serialize to megabytes. Skip caching rather than truncate: truncating would
// silently change what /lens DISPLAYS, and a cache miss only costs what the old
// code paid every time.
export const DISCOVERY_MAX_BYTES = 1_000_000;

const discoveryKey = (origin, scope) =>
  new Request(`https://lens-discovery.invalid/v1/${encodeURIComponent(origin)}${scope ? `/${encodeURIComponent(scope)}` : ""}`);

/**
 * How one origin's discovery blob is scoped in the cache.
 *
 * A FOREIGN origin's answers have nothing to do with which version of this
 * Worker is running, so the origin alone is the key and a deploy must not throw
 * that entry away: refilling it means re-asking a stranger 26 questions, which
 * is both slow and rude.
 *
 * OUR OWN origin is the opposite case, because every probe against it
 * self-dispatches in-process. The answers ARE this Worker, so a deploy changes
 * them at the instant it lands, and the six-hour TTL cannot see the one input
 * that actually invalidated them.
 *
 * Measured 2026-08-19, the day /ask shipped: production answered /ask correctly
 * while this site's own doors row went on reporting `no /ask`. The blob was
 * pre-deploy, and the proof was a field nobody looks at — its cached llms.txt
 * was 12,860 bytes against the 13,946 production was serving, exactly the
 * /ask section missing. Worth keeping, because the VERDICT could not settle
 * this on its own: "no /ask" is what a stale cache and a broken probe both look
 * like, and only a field that must have changed tells them apart.
 *
 * So the version rides in the key for self. A deploy mints a new one, the next
 * self-scan refills once per colo, and every scan after that hits cache exactly
 * as before. Skipping the cache outright was the obvious fix and the wrong one:
 * the self-scan is the first thing anyone tries here, and it would pay the full
 * fan-out every time.
 *
 * With no version to key on there is no safe cache, so it is skipped entirely.
 * That state is local dev, where the fan-out never leaves the isolate and where
 * a stale entry in .wrangler/state is a documented way to lose an afternoon.
 */
export function discoveryScope(origin, env) {
  let host;
  try {
    host = new URL(origin).hostname.toLowerCase();
  } catch {
    return { scope: null, cacheable: true };
  }
  if (host !== CANONICAL_HOST) return { scope: null, cacheable: true };
  const version = env?.CF_VERSION_METADATA?.id;
  return version ? { scope: version, cacheable: true } : { scope: null, cacheable: false };
}

// NB: selfLens is PASSED by the /lens scan path and read by nothing in here —
// only opts.fresh is. Typing the bag is what surfaced it. Left in place rather
// than deleted, because an ignored option is either a caller's leftover or a
// scoping intent that was never wired, and those want different fixes.
/**
 * The 27 doors one discovery pass knocks on, named once.
 *
 * This type exists because the two return paths below could not otherwise be
 * one type: the live path returns an object literal of these 27 fields, and the
 * cache path returns a spread of `hit.json()`. TypeScript unions those into a
 * shape carrying none of the fields, so the 27-way destructure in
 * lensInspect() read every door off a type that had no doors. That was
 * invisible while `span()` returned `any`; it is the same finding typing
 * queryBillableUsage's union produced in ledger.ts, one file over.
 *
 * PER-DOOR `any` IS DELIBERATE and adds no looseness that was not already
 * there. Each probe returns a genuinely different shape (a robots read carries
 * rules, a DNS-AID read carries SVCB records, a locked MCP door carries an auth
 * scheme), and pinning 27 of those is a much larger change than this one. What
 * the type buys today is the KEY SET, which is what the destructure needs and
 * what makes the door list greppable in one place instead of being spelled out
 * at three call sites that can drift apart.
 */
export type DiscoveryPayload = {
  robots: any;
  sitemap: any;
  sitemapDeclared: any;
  llms: any;
  llmsFull: any;
  aiTxt: any;
  secTxt: any;
  tdmrep: any;
  agentCard: any;
  openapi: any;
  aiPlugin: any;
  apiCatalog: any;
  mcp: any;
  nlweb: any;
  webBotAuth: any;
  openidConfig: any;
  oauthServer: any;
  oauthResource: any;
  authMd: any;
  mcpServerCard: any;
  agentSkills: any;
  ucp: any;
  acp: any;
  ap2: any;
  agentsMd: any;
  dnsAid: any;
  ech: any;
};

// ── one live discovery per invocation, when two scans share one ────────────
// Workers Free allows 50 subrequests per invocation, and a cold discovery is 36
// of them once its side's robots gate, page fetch, cache and Markdown probe are
// counted. So two cold sides in one compare were 72, and whichever side the
// ceiling landed on had most of its probes refused. Each probe caught its own
// error, so the refusal read as absence: two byte-identical origins compared
// as readiness 27 against 7, and which side lost was a race.
//
// The board is the arbitration. Each side peeks the doors cache first (one
// subrequest) and a hit needs nothing further. Sides that MISS wait until every
// side has either reported or finished, then exactly one of them runs live:
// the first missing side in `sides` order, so the choice is deterministic and a
// repeat compare gives the live run to whichever side is still cold. A second
// side on the SAME origin shares that run instead of repeating it, and any
// other missing side is deferred, which lensInspect reports as discovery not
// measured (phases.discoveryDeferred) rather than as zero.
//
// Deferral beats a partial fan-out because a partial fan-out is the bug: a
// deferred side says "not measured" and the next compare fills it in, while a
// refused side reports unknown on every probe it lost, and the rubric counts
// each unknown against the score.
type DiscoveryMode = "live" | "defer" | "share";
export type DiscoveryBoard = ReturnType<typeof discoveryBoard>;

export function discoveryBoard(sides: readonly string[]) {
  const reports = new Map<string, string | null>();
  const runs = new Map<string, { promise: Promise<any>; resolve: (value: any) => void }>();
  let decide: (modes: Map<string, DiscoveryMode>) => void = () => {};
  const decided = new Promise<Map<string, DiscoveryMode>>((resolve) => {
    decide = resolve;
  });
  const settle = () => {
    if (!sides.every((side) => reports.has(side))) return;
    const modes = new Map<string, DiscoveryMode>();
    let liveKey: string | null = null;
    for (const side of sides) {
      const key = reports.get(side) ?? null;
      if (key === null) {
        modes.set(side, "live");
        continue;
      }
      if (liveKey === null) {
        liveKey = key;
        modes.set(side, "live");
        let resolve: (value: any) => void = () => {};
        const promise = new Promise((r) => {
          resolve = r;
        });
        runs.set(key, { promise, resolve });
      } else {
        modes.set(side, key === liveKey ? "share" : "defer");
      }
    }
    decide(modes);
  };
  const report = (side: string, key: string | null) => {
    if (reports.has(side)) return;
    reports.set(side, key);
    settle();
  };
  return {
    /** This side needs no live run: a cache hit, a free origin, or a scan that ended early. Idempotent. */
    pass(side: string) {
      report(side, null);
    },
    /** This side missed the cache on `key`. Resolves once every side has reported. */
    async claim(side: string, key: string): Promise<DiscoveryMode> {
      report(side, key);
      return (await decided).get(side) || "defer";
    },
    /** The live side publishes its result, or null when it failed, for a sharer to reuse. */
    publish(key: string, result: any) {
      runs.get(key)?.resolve(result);
    },
    shared(key: string) {
      return runs.get(key)?.promise || Promise.resolve(null);
    },
  };
}

export type OriginDiscovery = DiscoveryPayload & { cached: boolean; shared?: boolean; refused?: boolean };
export type DiscoveryOpts = { fresh?: boolean; selfLens?: boolean; signal?: AbortSignal };

// Two signatures, because only a board can defer: every caller that passes no
// board (doors.ts, the single scan) always gets a payload back, and the type
// says so rather than making each of them handle a null they cannot receive.
export async function runOriginDiscovery(
  origin,
  hostname,
  env,
  fanOut: (origin: string, hostname: string, env: any, signal?: AbortSignal) => Promise<DiscoveryPayload>,
  opts: DiscoveryOpts & { board?: DiscoveryBoard; side?: string } = {},
): Promise<OriginDiscovery | null> {
  // `caches` is a Workers global and does not exist under plain node, where the
  // contract tests import this module. Absent cache means every call is a live
  // fan-out, which is exactly the previous behaviour.
  // `caches` is a bare global that may be undeclared; referencing it to hand it
  // to a parser would throw ReferenceError, so typeof is the only operator that
  // can ask. The one class lib/parse.ts cannot cover.
  // oxlint-disable-next-line no-restricted-syntax
  const cache = typeof caches !== "undefined" ? caches.default : null;
  const { scope, cacheable } = discoveryScope(origin, env);
  const key = discoveryKey(origin, scope);

  if (cache && cacheable && !opts.fresh) {
    try {
      const hit = await cache.match(key);
      if (hit) {
        // Cast rather than validated, and the cast is honest: this blob is
        // exactly `JSON.stringify(result)` from the live path below, written by
        // this same function. Nothing else writes this key.
        const cached = await hit.json<DiscoveryPayload>();
        opts.board?.pass(opts.side || "");
        return { ...cached, cached: true };
      }
    } catch {
      /* a cache read must never cost the scan */
    }
  }

  // A miss under a board waits its turn (see discoveryBoard). Our own origin
  // never takes the turn: its probes self-dispatch in-process, so all it spends
  // is the four DNS-over-HTTPS reads and its cache put.
  const board = opts.board;
  const side = opts.side || "";
  let claimed = false;
  if (board) {
    const free = dispatchesToSelf(hostname, env);
    if (free) board.pass(side);
    else {
      const mode = await board.claim(side, key.url);
      if (mode === "defer") return null;
      if (mode === "share") {
        const run = await board.shared(key.url);
        return run ? { ...run, cached: false, shared: true } : null;
      }
      claimed = true;
    }
  }

  let result: DiscoveryPayload | null = null;
  try {
    result = await fanOut(origin, hostname, env, opts.signal);
  } finally {
    // Published even on a throw (as null), so a side sharing this run is
    // released rather than left waiting on a promise nothing will resolve.
    if (claimed) board?.publish(key.url, result);
  }

  // A blob with a refusal in it describes this invocation's budget, and caching
  // it would serve that refusal as the origin's answer for six hours. Only a
  // fan-out the platform let finish (without a client abort) is written; a
  // refused one is returned for this scan alone, flagged, and re-asked next time.
  const refused = subrequestLimitIn(result);
  if (cache && cacheable && !refused && !opts.signal?.aborted) {
    try {
      const body = JSON.stringify(result);
      if (body.length <= DISCOVERY_MAX_BYTES) {
        await cache.put(
          key,
          new Response(body, {
            headers: { "content-type": "application/json", "cache-control": `max-age=${DISCOVERY_TTL}` },
          }),
        );
      }
    } catch {
      /* a cache write must never cost the scan either */
    }
  }
  return refused ? { ...result, cached: false, refused: true } : { ...result, cached: false };
}

export async function lensProbeDnsAid(hostname, parentSignal?: AbortSignal) {
  const names = ["_index._agents.", "_a2a._agents.", "_mcp._agents."].map((prefix) => prefix + hostname);
  if (parentSignal?.aborted) return { ok: false, found: false, names, error: "aborted" };
  try {
    const rows = await Promise.all(
      names.map(async (name) => {
        const deadline = probeSignal(4500, parentSignal);
        const url = "https://cloudflare-dns.com/dns-query?name=" + encodeURIComponent(name) + "&type=SVCB&do=1";
        const res = await fetch(url, { headers: { accept: "application/dns-json" }, signal: deadline, cf: { cacheTtl: 0 } });
        const body = await res.json<{ Answer?: any[]; AD?: boolean }>();
        const answers = Array.isArray(body.Answer) ? body.Answer : [];
        return { name, status: res.status, dnssecValidated: body.AD === true, answers: answers.filter((a) => a.type === 64 || a.type === 65).length };
      }),
    );
    const records = rows.filter((r) => r.answers > 0);
    return { ok: true, found: records.length > 0, dnssecValidated: records.some((r) => r.dnssecValidated), names, records: rows };
  } catch (e) {
    return { ok: false, found: false, names, error: (e && e.message) || String(e) };
  }
}

// These are representative request identities, not claims about the exact
// implementation each vendor uses. A bot view is a bounded GET observation;
// the policy verdict in Terms remains the source of truth for robots.txt.
//
// The two `role: "control"` rows are the reason this table can be read at all,
// and they were missing until 2026-08-21. A crawler row returning 403 has two
// completely different explanations — the origin refuses that NAME, or the
// origin refuses this instrument (our datacenter IP, our TLS fingerprint, our
// missing cookie) and would refuse anything. Those are indistinguishable from
// a crawler-only sample, so every scan of a hard-walled origin used to render
// as "blocks all AI crawlers" when the honest answer was "we never got in".
// Measured the day they were added: medium.com and quora.com answer 403 to
// Chrome as well, so every AI-crawler row on those hosts is uninterpretable.
//
// Controls are DISPLAYED and never SCORED. `lensFieldEvidence` filters them out
// of `sampledBots`, because counting a browser as a bot identity that received
// an unblocked response would reward exactly the site that serves humans and
// refuses every machine.
export const LENS_BOT_VIEWS = [
  {
    key: "Chrome",
    label: "Chrome",
    owner: "a browser",
    role: "control",
    ua: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36",
  },
  { key: "curl", label: "curl", owner: "a plain HTTP client", role: "control", ua: "curl/8.7.1" },

  { key: "Googlebot", label: "Googlebot", owner: "Google", role: "search", ua: "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)" },
  { key: "GPTBot", label: "GPTBot", owner: "OpenAI", role: "train", ua: "GPTBot/1.0" },
  { key: "ClaudeBot", label: "ClaudeBot", owner: "Anthropic", role: "train", ua: "ClaudeBot/1.0" },
  { key: "CCBot", label: "CCBot", owner: "Common Crawl", role: "train", ua: "CCBot/2.0" },
  { key: "Google-Extended", label: "Google-Extended", owner: "Google", role: "train", ua: "Google-Extended" },
  { key: "PerplexityBot", label: "PerplexityBot", owner: "Perplexity", role: "answers", ua: "PerplexityBot/1.0" },
  { key: "ChatGPT-User", label: "ChatGPT-User", owner: "OpenAI", role: "answers", ua: "ChatGPT-User/1.0" },
  { key: "Claude-User", label: "Claude-User", owner: "Anthropic", role: "answers", ua: "Claude-User/1.0" },
];

// The bot-views tier: lensFetch's browser-shaped headers under another
// crawler's user agent.
export async function lensFetchAsBot(targetUrl, env, signal, userAgent) {
  const headers = new Headers({
    "user-agent": userAgent,
    accept: "text/html,application/xhtml+xml,application/xml;q=0.9,text/plain;q=0.8,*/*;q=0.7",
    "accept-language": "en-US,en;q=0.9",
  });
  if (!URL.canParse(targetUrl)) throw new TypeError("Invalid URL");
  // The same self-or-network boundary as lensFetch, with this profile's UA and
  // deliberately NO signature: "unsigned-probe" sends these headers verbatim.
  // It still validates every hop (a refused hop reads as an unreachable target,
  // which is what it is) and still obeys AadharshBot's robots opt-out, so a
  // diagnostic UA comparison cannot be a back door around our own.
  const read = await outboundRead(targetUrl, env, {
    method: "GET",
    headers,
    signal,
    identity: { as: "unsigned-probe" },
    maxHops: 4,
  });
  if (read.ok) return read.response;
  if (read.reason === "robots") throw read.cause;
  return new Response(null, { status: 502, statusText: "Blocked redirect" });
}

async function lensProbeBotView(targetUrl, env, profile, parentSignal?: AbortSignal) {
  if (parentSignal?.aborted) {
    return {
      key: profile.key,
      label: profile.label,
      owner: profile.owner,
      role: profile.role || "train",
      userAgent: profile.ua,
      status: null,
      contentType: "",
      sampleBytes: 0,
      blocked: false,
      challenge: false,
      error: "aborted",
    };
  }
  const deadline = probeSignal(4500, parentSignal);
  try {
    const res = await lensFetchAsBot(targetUrl, env, deadline, profile.ua);
    const contentType = (res.headers.get("content-type") || "").split(";")[0].trim();
    const cap = await lensReadCapped(res, 2048);
    const challenge = res.headers.get("cf-mitigated") === "challenge" || /challenge-platform|<title>Just a moment/i.test(cap.text);
    const view = {
      key: profile.key,
      label: profile.label,
      owner: profile.owner,
      role: profile.role || "train",
      userAgent: profile.ua,
      status: res.status,
      contentType,
      sampleBytes: cap.text.length,
      blocked: challenge || [401, 403, 406, 429, 451].includes(res.status),
      challenge,
      // res.url is "" for a same-origin response built inside the worker (SELF_FETCH /
      // ASSETS), so `res.url !== targetUrl` reported redirected:true for every bot on any
      // aadhar.sh scan. Fall back to targetUrl, matching lensInspect's `res.url || targetUrl`.
      redirected: (res.url || targetUrl) !== targetUrl,
    };
    // The sample rides on a symbol key so it never reaches JSON (lens-walls.ts),
    // and classifyWalls reads it to ask whether a 2xx was really the site.
    view[VIEW_SAMPLE] = cap.text;
    return view;
  } catch (e) {
    return {
      key: profile.key,
      label: profile.label,
      owner: profile.owner,
      role: profile.role || "train",
      userAgent: profile.ua,
      status: null,
      contentType: "",
      sampleBytes: 0,
      blocked: false,
      challenge: false,
      error: (e && e.message) || String(e),
    };
  }
}

export function lensProbeBotViews(targetUrl, env, parentSignal?: AbortSignal) {
  return Promise.all(LENS_BOT_VIEWS.map((profile) => lensProbeBotView(targetUrl, env, profile, parentSignal)));
}

// The discovery probes are the fan-out: one scan signs ~28 of them, so they
// carry sig1 alone. Exported so lens-markdown's replay can say the same.
export const FAN_OUT = { postQuantum: false } as const;

// small, forgiving probe for a single site-level file.
// `accept` is optional and forwards to lensFetch, which has always taken one.
// lib/doors.ts needs it to ask a page for its Markdown twin at the page's own
// URL; every existing caller omits it and gets the previous default.
export async function lensProbe(url, env, accept?, parentSignal?: AbortSignal) {
  if (parentSignal?.aborted) return { ok: false, error: "aborted", url };
  try {
    const deadline = probeSignal(5000, parentSignal);
    const res = await lensFetch(url, env, deadline, accept, FAN_OUT);
    if (!res.ok) {
      try {
        await res.body?.cancel();
      } catch (_e) {
        // Cancel only frees a body nobody reads; one already closed has nothing to free.
      }
      const headers = {};
      for (const [key, value] of res.headers) headers[key.toLowerCase()] = value;
      return { ok: false, status: res.status, url, headers };
    }
    const cap = await lensReadCapped(res, 256 * 1024);
    // `headers` is additive and exists for dict.ts, whose whole subject is the
    // response headers rather than the body. Flattened to a plain object so the
    // audit can be a pure function of it and therefore testable without a fetch.
    const headers = {};
    for (const [key, value] of res.headers) headers[key.toLowerCase()] = value;
    return { ok: true, status: res.status, url, contentType: res.headers.get("content-type") || "", headers, body: cap.text, truncated: cap.truncated };
  } catch (e) {
    return { ok: false, error: (e && e.message) || String(e), url };
  }
}

// AGENTS.md / agents.md — the 2025 convention for telling an agent how to work
// with a codebase or service (the CLI wave's answer to "where's the contract").
// Case varies by host, so try the lowercase web form first, then the uppercase
// repo form. `present` requires a non-trivial body, not just a 200, so an SPA
// catch-all serving HTML for everything doesn't read as a real AGENTS.md.
export async function lensProbeAgentsMd(origin, env, parentSignal?: AbortSignal) {
  // A variant that never answered (a thrown fetch, a 5xx, the platform's
  // subrequest ceiling) is not evidence the file is missing. Both variants have
  // to be ASKED before "not found" is a claim, so an unanswered one makes the
  // whole result unknown and carries its error forward.
  let unanswered: { error?: string; status?: number } | null = null;
  for (const name of ["/agents.md", "/AGENTS.md"]) {
    const p = await lensProbe(origin + name, env, undefined, parentSignal);
    const body = ((p && p.body) || "").trim();
    const looksMd = body.length > 40 && !/^\s*<(?:!doctype|html)/i.test(body);
    if (p && p.ok && looksMd) return { ok: true, present: true, variant: name, status: p.status, body, truncated: p.truncated };
    if (p && p.ok && !looksMd)
      return {
        ok: true,
        present: false,
        variant: name,
        status: p.status,
        note: "answered, but the body looks like a catch-all HTML page, not Markdown instructions",
      };
    if (!unanswered && lensProbeUnanswered(p)) unanswered = p;
  }
  if (unanswered) {
    return {
      ok: false,
      present: false,
      unknown: true,
      note: "probe did not answer",
      ...(unanswered.error ? { error: unanswered.error } : { status: unanswered.status }),
    };
  }
  return { ok: false, present: false, note: "no /agents.md or /AGENTS.md found" };
}

// ── agent doors ---------------------------------------------------------------
// Does this site publish surfaces for agents, or must they brute-force the
// human page? The research question behind the whole machine-internet thread
// (publish-for-agents vs drive-the-human-web), probed live per site.

// The reason a probe never answered, kept on the result as `error`. Three probes
// below dropped it and said only "probe failed", which is honest to a reader and
// blind to the one caller that matters: subrequestLimitIn (lib/budget.ts) walks
// a result for an `error` naming the platform's ceiling, and a refusal with no
// error on it is a refusal nothing can tell from a timeout. That is how a
// discovery blob full of refused probes could be cached as an origin's answer.
export function probeErrorText(e) {
  return (e && e.message) || String(e);
}

// /mcp — Streamable HTTP MCP servers answer a GET with SSE, a JSON-RPC error,
// 401 + WWW-Authenticate (OAuth-protected), or a POST-only 4xx in JSON. A SPA
// answering 200 text/html is a router fallback, not a server.
export async function lensProbeMcp(origin, env, parentSignal?: AbortSignal) {
  if (parentSignal?.aborted) return { verdict: "unknown", detail: "probe failed", error: "aborted" };
  try {
    const deadline = probeSignal(5000, parentSignal);
    const res = await lensFetch(origin + "/mcp", env, deadline, "application/json, text/event-stream", FAN_OUT);
    const ct = (res.headers.get("content-type") || "").split(";")[0].trim();
    const www = res.headers.get("www-authenticate") || "";
    const head = (await lensReadCapped(res, 2048)).text;
    if (/^text\/event-stream$/i.test(ct)) return { verdict: "yes", detail: "SSE stream at /mcp" };
    if (/jsonrpc/i.test(head)) return { verdict: "yes", detail: "JSON-RPC answer at /mcp (HTTP " + res.status + ")" };
    if (res.status === 401 && www) return { verdict: "likely", detail: "401 + WWW-Authenticate at /mcp (OAuth-protected server)" };
    if ([400, 405, 406].includes(res.status) && /json/i.test(ct))
      return { verdict: "maybe", detail: "HTTP " + res.status + " " + ct + " at /mcp (POST-only server?)" };
    return { verdict: "no", detail: res.status === 404 ? "no /mcp" : "HTTP " + res.status + (ct ? " " + ct : "") };
  } catch (e) {
    return { verdict: "unknown", detail: "probe failed", error: probeErrorText(e) };
  }
}

// Accept: text/markdown — Cloudflare-style content negotiation: the same URL,
// re-served for machines. Supported iff the content-type actually flips.
export async function lensProbeMdNego(pageUrl, env, parentSignal?: AbortSignal) {
  if (parentSignal?.aborted) return { supported: false, note: "probe failed", error: "aborted" };
  try {
    const deadline = probeSignal(5000, parentSignal);
    const res = await lensFetch(pageUrl, env, deadline, "text/markdown", FAN_OUT);
    const ct = (res.headers.get("content-type") || "").split(";")[0].trim();
    try {
      await res.body?.cancel();
    } catch (_e) {
      // Cancel only frees a body nobody reads; one already closed has nothing to free.
    }
    return { supported: /^text\/markdown$/i.test(ct), contentType: ct, status: res.status };
  } catch (e) {
    return { supported: false, note: "probe failed", error: probeErrorText(e) };
  }
}

// WebMCP is a page-level JS API, so the marker lives in the HTML we already
// fetched — no extra request. Two shapes reach that HTML, and until 2026-08-06
// this only knew the first:
//
//   inline — the site calls document.modelContext.registerTool() itself, so the
//     call sites are right there in the document.
//   bridge — the site turns WebMCP on at its CDN and a LOADER tag is injected;
//     every registerTool call lives in the external module, where a scan of the
//     document cannot see it. Cloudflare's is `<script type="module"
//     src="/.webmcp/bridge.js" data-packs="…">`, injected by HTMLRewriter at the
//     edge, and it proxies the origin's own MCP server (`data-mcp-url`, default
//     `/mcp`) into the page.
//
// Missing the bridge shape mattered more every week: it is one dashboard toggle,
// so the population of sites carrying it grows without any of them writing a line
// of code, and a scan calling all of them "no WebMCP" would have been quietly
// wrong at increasing scale. `kind` is reported because the two are genuinely
// different claims — inline means somebody wrote tools for this page, bridge means
// an MCP server got hoisted into it — and a reader deserves to tell them apart.
const WEBMCP_MARKERS = [
  { kind: "inline", re: /navigator\.modelContext|document\.modelContext|modelContext\.(?:registerTool|provideContext)|window\.webmcp/i },
  { kind: "bridge", re: /\/\.webmcp\/bridge\.js|\bdata-(?:packs|mcp-url)=/i },
];
export function lensDetectWebmcp(html) {
  const body = String(html || "");
  for (const { kind, re } of WEBMCP_MARKERS) {
    const m = body.match(re);
    if (m) return { found: true, kind, marker: m[0] };
  }
  return { found: false };
}

// a well-known JSON probe only counts if the body parses AND has the right
// shape — SPAs answer 200 text/html for every path, and that must read as
// absent, not present. And a probe that never answered reads as UNKNOWN,
// not absent — same honesty rule as the robots.txt tier.
// One predicate for "this probe never actually answered the question", shared by
// both JSON interpreters below so they cannot disagree. lensProbe only sets .error
// when the fetch THROWS; a reachable-but-broken origin returns { ok:false, status:503 }
// with no error, which is still not an answer. (429 stays a definitive negative here,
// matching the door tier; revisit if rate-limited probes need their own "unknown".)
export function lensProbeUnanswered(probe) {
  return !probe || !!probe.error || !!(probe.status && probe.status >= 500);
}

export function lensJsonDoor(probe, validate, label) {
  if (!probe || !probe.ok) {
    return { present: false, status: probe ? probe.status : null, unknown: lensProbeUnanswered(probe) };
  }
  let j: any = null;
  try {
    j = JSON.parse(probe.body);
  } catch (_e) {
    return { present: false, note: "answered, but not JSON (SPA fallback?)" };
  }
  if (!asRecord(j) || !validate(j)) return { present: false, note: "JSON, but not " + label + "-shaped" };
  return { present: true, json: j };
}

export function lensAgentDoors({ llmsTxt, mdNego, mcp, nlweb, webmcp, agentCard, openapi, aiPlugin, apiCatalog }) {
  const doors: Record<string, any> = {
    mcp: mcp || { verdict: "unknown" },
    nlweb: nlweb || { verdict: "unknown" },
    webmcp: webmcp || { found: false },
    agentCard: lensJsonDoor(agentCard, (j) => j.name && (j.url || j.skills || j.capabilities || j.protocolVersion), "agent-card"),
    openapi: lensJsonDoor(openapi, (j) => j.openapi || j.swagger, "OpenAPI"),
    aiPlugin: lensJsonDoor(aiPlugin, (j) => j.schema_version || j.name_for_model, "ai-plugin"),
    apiCatalog: lensJsonDoor(apiCatalog, (j) => j.linkset, "linkset"),
    mdNegotiation: mdNego || { supported: false, note: "not probed (non-HTML target)" },
    llmsTxt: {
      present: !!(llmsTxt && llmsTxt.ok),
      unknown: !!(llmsTxt && !llmsTxt.ok && llmsTxt.error),
    },
  };
  if (doors.agentCard.present) doors.agentCard.detail = String(doors.agentCard.json.name || "").slice(0, 80);
  if (doors.openapi.present) doors.openapi.detail = "OpenAPI " + String(doors.openapi.json.openapi || doors.openapi.json.swagger).slice(0, 20);
  if (doors.aiPlugin.present) doors.aiPlugin.detail = String(doors.aiPlugin.json.name_for_model || "manifest").slice(0, 80);
  if (doors.apiCatalog.present)
    doors.apiCatalog.detail =
      (doors.apiCatalog.json.linkset || []).length + " linkset entr" + ((doors.apiCatalog.json.linkset || []).length === 1 ? "y" : "ies");
  for (const k of ["agentCard", "openapi", "aiPlugin", "apiCatalog"]) delete doors[k].json;

  // the verdict: action surfaces beat readable ones beat nothing.
  const action: string[] = [];
  if (doors.mcp.verdict === "yes" || doors.mcp.verdict === "likely") action.push("an MCP endpoint");
  if (doors.nlweb.verdict === "maybe" || doors.nlweb.verdict === "likely") action.push("an NLWeb-shaped /ask");
  if (doors.webmcp.found) action.push("in-page WebMCP tools");
  if (doors.agentCard.present) action.push("an A2A agent card");
  const readable: string[] = [];
  if (doors.llmsTxt.present) readable.push("llms.txt");
  if (doors.mdNegotiation.supported) readable.push("markdown negotiation");
  if (doors.apiCatalog.present) readable.push("an RFC 9264 API catalog");
  if (doors.openapi.present) readable.push("OpenAPI");
  if (doors.aiPlugin.present) readable.push("a legacy ai-plugin manifest");
  // probes that never answered can't vote — say so rather than undercount.
  const unknowns: string[] = [];
  if (doors.llmsTxt.unknown) unknowns.push("llms.txt");
  if (doors.mcp.verdict === "unknown") unknowns.push("/mcp");
  if (doors.nlweb.verdict === "unknown") unknowns.push("/ask");
  if (doors.mdNegotiation.note === "probe failed") unknowns.push("markdown negotiation");
  for (const [k, label] of [
    ["agentCard", "agent card"],
    ["openapi", "OpenAPI"],
    ["aiPlugin", "ai-plugin"],
    ["apiCatalog", "api-catalog"],
  ]) {
    if (doors[k].unknown) unknowns.push(label);
  }

  // a timed-out probe can hide an action/readable door too, not just flip a
  // human-only verdict — so hedge on every verdict where unknowns remain.
  const hedge = unknowns.length
    ? " (" + unknowns.length + " probe" + (unknowns.length > 1 ? "s" : "") + " never answered, so this may undercount: " + unknowns.join(", ") + ")"
    : "";
  let verdict, note;
  if (action.length) {
    verdict = "agent-native";
    note = "This site publishes action surfaces: " + action.join(", ") + (readable.length ? ", plus " + readable.join(", ") + "." : ".") + hedge;
  } else if (readable.length) {
    verdict = "agent-readable";
    note = "This site publishes for machine readers (" + readable.join(", ") + ") but exposes no action surface." + hedge;
  } else if (unknowns.length) {
    verdict = "human-only";
    note =
      "No agent door answered, but " +
      unknowns.length +
      " probe" +
      (unknowns.length > 1 ? "s" : "") +
      " (" +
      unknowns.join(", ") +
      ") never got a response, so this verdict may undercount.";
  } else {
    verdict = "human-only";
    note = "No agent door found. An agent here must brute-force the human page, and the AI view prices exactly that.";
  }
  doors.strategy = { verdict, note, action, readable, unknowns };
  return doors;
}
