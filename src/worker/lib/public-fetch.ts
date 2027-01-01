// URL policy and bounded redirect reads shared by the public-facing Workers.
// The SSRF floor for every outbound fetch a visitor can aim: reject hosts that
// resolve inside the network rather than out on the public web, cloud-metadata
// endpoint included. It lives here, with the other bounded-fetch helpers, because
// three callers need the SAME answer — /lens, webmention source verification, and
// serendipity's cover proxy. It was written out twice (lensHostBlocked and
// coverHostBlocked, byte-identical), which is one edit away from a hole that only
// opens on one surface; consolidated 2026-07-28.
//
// Host-shaped only, deliberately. A name that resolves to a private address still
// passes here, so this is a floor and not the whole control: callers pair it with
// the scheme/port allowlist and a redirect re-check.
//
// Four shapes were measured through this function on 2026-08-07 and came back
// ALLOW, so each one below is a hole that was open rather than a hypothetical:
//
//   localhost.        a trailing dot is a legal absolute FQDN and resolves the
//   127.0.0.1.        same, but `=== "localhost"` and the dotted-quad regex both
//                     miss it. Normalized off before any comparison.
//   ::                the unspecified address. Routes to loopback on a stack that
//                     accepts it, and `=== "::1"` does not cover it.
//   ::ffff:127.0.0.1  v4-mapped IPv6. The one that matters: the whole dotted-quad
//   ::ffff:169.254…   table below was being skipped because the host does not
//                     match the v4 regex, so the metadata address had a spelling
//                     that walked straight through.
//   fe81:: … febf::   link-local is fe80::/10, which is every prefix fe80 through
//                     febf. Matching the literal string "fe80:" covered one of 64.
//
// The v4 table is applied to every IPv6 address that carries an IPv4 one, by
// unwrapping it to its dotted quad and re-testing, so the spellings can never
// drift apart again. Until 2026-12-01 only the v4-mapped prefix was unwrapped,
// and [::ffff:0:7f00:1], [64:ff9b::7f00:1], [::7f00:1] and [2002:7f00:1::] all
// passed (contract-public-fetch-refuses-every-spelling generated them).
export function privateHostBlocked(host) {
  const h = String(host || "")
    .toLowerCase()
    .replace(/^\[|\]$/g, "")
    .replace(/\.$/, "");
  if (!h) return true;
  if (h === "localhost" || h.endsWith(".localhost") || h.endsWith(".local") || h.endsWith(".internal") || h.endsWith(".onion")) return true;
  if (/^f[cd][0-9a-f]{2}:/.test(h)) return true; // fc00::/7 unique-local; a name like fdic.gov has no colon
  if (/^fe[89ab][0-9a-f]:/.test(h)) return true; // fe80::/10 link-local, all 64 prefixes
  // Every address is read as its 8 groups, in whichever spelling arrives.
  // `new URL("https://[::ffff:169.254.169.254]/").hostname` is
  // `[::ffff:a9fe:a9fe]`: the WHATWG parser rewrites a dotted tail into hex
  // groups, and matching only the dotted form let every URL through until
  // 2026-08-08, after a unit test that called this function with a shape no
  // caller produces reported it fixed.
  const groups = h.includes(":") ? ipv6Groups(h) : null;
  if (groups) {
    if (groups[0] === 0x64 && groups[1] === 0xff9b && groups[2] === 1) return true; // 64:ff9b:1::/48, local-use NAT64 (RFC 8215)
    const v4 = embeddedV4(groups);
    if (v4 !== null) return privateHostBlocked(v4);
  }
  const m = h.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (m) {
    const a = +m[1],
      b = +m[2];
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true; // link-local incl. 169.254.169.254 metadata
    if (a === 192 && b === 168) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
    if (a >= 224) return true; // multicast / reserved
  }
  return false;
}

// An IPv6 literal as its 8 groups, or null when it isn't one. A dotted IPv4
// tail becomes the last 2 groups.
function ipv6Groups(h: string): number[] | null {
  const dotted = h.match(/^(.*:)(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  let hex = h;
  if (dotted) {
    const quad = dotted.slice(2).map(Number);
    if (quad.some((o) => o > 255)) return null;
    hex = `${dotted[1]}${((quad[0] << 8) | quad[1]).toString(16)}:${((quad[2] << 8) | quad[3]).toString(16)}`;
  }
  const halves = hex.split("::");
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(":") : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const fill = halves.length === 2 ? 8 - head.length - tail.length : 0;
  if (fill < 0) return null;
  const parts = [...head, ...Array.from({ length: fill }, () => "0"), ...tail];
  if (parts.length !== 8 || !parts.every((p) => /^[0-9a-f]{1,4}$/.test(p))) return null;
  return parts.map((p) => parseInt(p, 16));
}

// The dotted IPv4 address an IPv6 one carries, or null when it carries none.
function embeddedV4(groups: number[]): string | null {
  const quad = (high: number, low: number) => `${high >> 8}.${high & 0xff}.${low >> 8}.${low & 0xff}`;
  const zeroBefore = (end: number) => groups.slice(0, end).every((g) => g === 0);
  if (zeroBefore(5) && groups[5] === 0xffff) return quad(groups[6], groups[7]); // ::ffff:0:0/96, v4-mapped
  if (zeroBefore(4) && groups[4] === 0xffff && groups[5] === 0) return quad(groups[6], groups[7]); // ::ffff:0:0:0/96, v4-translated
  if (zeroBefore(6)) return quad(groups[6], groups[7]); // ::/96, v4-compatible; :: and ::1 land in 0.0.0.0/8
  if (groups[0] === 0x64 && groups[1] === 0xff9b && groups.slice(2, 6).every((g) => g === 0)) return quad(groups[6], groups[7]); // 64:ff9b::/96, NAT64
  if (groups[0] === 0x2002) return quad(groups[1], groups[2]); // 2002::/16, 6to4
  return null;
}

// Only public http(s). Reject loopback / private / link-local / cloud-metadata
// literals + non-standard ports. (Workers can't egress to the internal network
// anyway, but blocking the obvious literals is cheap hygiene.)
//
// It lives HERE, next to the host floor it wraps, because `lens-reader/` is a
// SEPARATE Worker that aims the same visitor-supplied URL at the same public
// internet, and a second copy of an SSRF allowlist is the kind of duplicate that
// passes review on the day it is written and diverges quietly afterwards.
// lens.ts re-exports it for its callers and the contract tests that name it.
export function validateLensTarget(raw) {
  const s0 = String(raw || "").trim();
  if (!s0) return { ok: false, error: "Type a URL to inspect." };
  if (/^[a-z][a-z0-9+.-]*:/i.test(s0) && !/^https?:\/\//i.test(s0)) {
    return { ok: false, error: "Only http and https URLs." };
  }
  const s = /^https?:\/\//i.test(s0) ? s0 : "https://" + s0;
  let url;
  try {
    url = new URL(s);
  } catch {
    return { ok: false, error: "That doesn't parse as a URL." };
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return { ok: false, error: "Only http and https URLs." };
  // Credentials in the authority are refused rather than stripped. A scan is a
  // public read published back to the visitor, so a URL carrying a secret is
  // either a mistake or an attempt to make this site replay it; stripping would
  // quietly scan a different resource than the one that was typed.
  if (url.username || url.password) return { ok: false, error: "Remove the credentials from that URL." };
  if (url.port && url.port !== "80" && url.port !== "443") return { ok: false, error: "Only ports 80 and 443 are allowed." };
  if (privateHostBlocked(url.hostname)) return { ok: false, error: "That host is on the no-fetch list (localhost / private / link-local)." };
  return { ok: true, url: url.toString() };
}

// Follow redirects one hop at a time so every hop is checked, rather than asking
// fetch to follow them and inspecting only where it landed. A check after the
// fact still fetches and returns the body of a public URL that 302s to a blocked
// host; validating per hop means the request to the blocked host is never made.
//
// `check` is the caller's full allowlist (scheme, port, host), not just this
// module's host floor, because a redirect can change the scheme and port too.
// A per-hop init can sign the validated authority; fixed headers serve unsigned
// reads. The callback runs only after the URL has passed the policy check.
//
// `transport` is the network adapter. Absent, each hop goes to the global
// `fetch`, read at call time. lib/outbound.ts and lib/botauth.ts pass
// `env.OUTBOUND_TRANSPORT`, which only a test ever sets, so a fake network
// reaches this loop by injection and the per-hop check still runs before it.
export type PublicTransport = (url: string, init: RequestInit) => Promise<Response>;

export async function fetchFollowingPublicRedirects(
  url,
  init: (url: string) => RequestInit | Promise<RequestInit>,
  check,
  maxHops = 4,
  transport?: PublicTransport | null,
): Promise<{ ok: true; response: Response; finalUrl: string; hops: number } | { ok: false; error: string; blockedHop: number; url: string }> {
  let current = url;
  for (let hop = 0; hop <= maxHops; hop++) {
    const verdict = check(current);
    if (!verdict.ok) return { ok: false, error: verdict.error, blockedHop: hop, url: current };
    const options = await init(current);
    const hopInit = { ...options, redirect: "manual" as const };
    const response = await (transport ? transport(current, hopInit) : fetch(current, hopInit));
    const location = [301, 302, 303, 307, 308].includes(response.status) ? response.headers.get("location") : null;
    if (location === null) return { ok: true, response, finalUrl: response.url || current, hops: hop };
    try {
      await response.body?.cancel();
    } catch (_e) {
      /* nothing buffered yet */
    }
    let next;
    try {
      next = new URL(location, current).toString();
    } catch {
      return { ok: false, error: "That redirect target does not parse as a URL.", blockedHop: hop, url: current };
    }
    current = next;
  }
  return { ok: false, error: `That URL redirected more than ${maxHops} times.`, blockedHop: maxHops, url: current };
}

const ENCODER = new TextEncoder();
const DECODER = new TextDecoder("utf-8");

/** Free a body nobody will read. One that is closed, locked or errored has nothing left to free. */
export async function discardBody(response: Response | null | undefined) {
  try {
    await response?.body?.cancel();
  } catch {
    // Nothing to free.
  }
}

export const DEFAULT_CRAWL_BODY_CAP = 200 * 1024;

// Read at most maxBytes from a response stream. A second read after the cap
// distinguishes an exactly-max-sized body from a truncated one without ever
// buffering an unbounded response.
export async function readResponseCapped(response, maxBytes = DEFAULT_CRAWL_BODY_CAP, signal?: AbortSignal) {
  const read = await readBytesCapped(response, maxBytes, signal);
  if (!read) return { text: "", bytesRead: 0, truncated: false, digest: "" };
  return {
    text: DECODER.decode(read.bytes),
    bytesRead: read.bytes.byteLength,
    truncated: read.truncated,
    digest: await sha256Hex(read.bytes),
  };
}

// The capped read without the text or the hash, for a caller that keeps
// neither: lib/http.ts reads every request body through it. null means the
// response had no body to read.
export async function readBytesCapped(response, maxBytes: number, signal?: AbortSignal): Promise<{ bytes: Uint8Array; truncated: boolean } | null> {
  const reader = response && response.body && response.body.getReader ? response.body.getReader() : null;
  if (!reader) {
    signal?.throwIfAborted();
    return null;
  }

  // Annotated because an empty literal infers `never[]` under strictNullChecks,
  // which the lens-reader Worker's program turns on: TypeScript only lets an
  // array evolve from its pushes while that flag is off.
  const chunks: Uint8Array[] = [];
  let bytesRead = 0;
  let truncated = false;
  // Internal responses have no fetch transport to cancel their body for us.
  const abort = () => {
    void reader.cancel(signal?.reason).catch(() => {});
  };
  signal?.addEventListener("abort", abort, { once: true });
  if (signal?.aborted) abort();
  try {
    for (;;) {
      signal?.throwIfAborted();
      const { done, value } = await reader.read();
      signal?.throwIfAborted();
      if (done) break;
      if (!value.byteLength) continue;
      if (bytesRead >= maxBytes) {
        truncated = true;
        break;
      }
      const take = Math.min(value.byteLength, maxBytes - bytesRead);
      chunks.push(value.subarray(0, take));
      bytesRead += take;
      if (take < value.byteLength) {
        truncated = true;
        break;
      }
    }
  } finally {
    signal?.removeEventListener("abort", abort);
    if (truncated) {
      try {
        await reader.cancel();
      } catch (_e) {
        // The bytes already read are the result; a failed cancel leaves nothing to clean up.
      }
    }
  }

  const bytes = new Uint8Array(bytesRead);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { bytes, truncated };
}

export async function sha256Hex(value) {
  const bytes = value instanceof Uint8Array ? value : ENCODER.encode(String(value ?? ""));
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return digest.toHex();
}
