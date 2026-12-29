// Same dataset as speculation.ts, separate event kinds. A proposal and a
// visible document can be compared in aggregate without a request or user ID.
import type { Env } from "./lib/env.ts";
import { CANONICAL_HOST } from "./lib/const.ts";
import { parseFamilyDictionary, tagFromAvailableDictionary } from "./lib/dictionary-names.ts";
import type { DeltaCoding } from "./lib/dictionary-names.ts";
import { CODEC_PAIRS, PAGE_DICTIONARY } from "./lib/shell-assets.ts";
import { cappedRequestBody, wantsMarkdown } from "./lib/http.ts";
import { asRecord, asText } from "./lib/parse.ts";
import { engineOf, versionBlob } from "./speculation.ts";

type Sink = Pick<Env, "SPECULATION" | "CF_VERSION_METADATA">;
const pages = ["/", "/garage", "/writing", "/reading", "/coffee", "/about", "/serendipity", "/photos", "/lens", "/pixel-peeper", "/lwe"];
const groups = [...pages, "garage-post", "writing-post", "other"];
function group(path: string) {
  return pages.includes(path) ? path : path.startsWith("/garage/") ? "garage-post" : path.startsWith("/writing/") ? "writing-post" : "other";
}
const codings = ["br", "gzip", "zstd", "dcb", "dcz", "identity", "unknown"];
const tiers = ["moderate", "eager", "conservative", "immediate"];
const triggers = ["direct", ...["prefetch", "prerender"].flatMap((kind) => [kind, ...tiers.map((tier) => kind + "-" + tier)])];
const fields = [[...groups, "entry"], groups, triggers, ["none", "family", "other"], ["offer", "skip"], codings];
function engine(request: Request) {
  return engineOf(request.headers.get("user-agent") || "");
}
function source(request: Request, url: URL) {
  const ref = URL.parse(request.headers.get("referer") || "");
  return ref && ref.origin === url.origin ? group(ref.pathname) : "entry";
}
function eligible(request: Request, url: URL) {
  return url.hostname === CANONICAL_HOST && request.headers.get("sec-gpc") !== "1" && request.headers.get("dnt") !== "1";
}

function dualOffer(request: Request) {
  const cf = "cf" in request ? asRecord(request.cf) : null;
  const offers = (asText(cf?.clientAcceptEncoding) ?? request.headers.get("accept-encoding") ?? "")
    .toLowerCase()
    .split(",")
    .map((s) => s.trim());
  const accepted = new Set(offers);
  return accepted.has("dcz") && accepted.has("dcb") && offers.filter((s) => /^dc[bz]\b/.test(s)).length === 2;
}

// One independent draw per unconditioned document request. Keep the
// destination exact in the ledger, with no arbitrary paths or identifiers.
export function codecArm(request: Request, url: URL, pairs = CODEC_PAIRS, draw = Math.random): DeltaCoding | null {
  const h = request.headers;
  if (
    !h.has("available-dictionary") ||
    request.method !== "GET" ||
    !eligible(request, url) ||
    wantsMarkdown(request) ||
    url.search ||
    h.get("sec-fetch-dest") !== "document" ||
    h.get("sec-fetch-mode") !== "navigate" ||
    ["range", "if-none-match", "if-modified-since", "if-match", "if-unmodified-since", "purpose", "sec-purpose"].some((name) => h.has(name)) ||
    !pages.includes(url.pathname) ||
    !pairs.paths.includes(url.pathname) ||
    !pairs.tag ||
    tagFromAvailableDictionary(h.get("available-dictionary")) !== pairs.tag ||
    !dualOffer(request)
  )
    return null;
  return draw() < 0.5 ? "dcz" : "dcb";
}

function transferSize(response: Response) {
  const bytes = Number(response.headers.get("content-length"));
  return Number.isSafeInteger(bytes) && bytes > 0 && bytes <= 10000000 ? [1, bytes, 1] : [1, 0, 0];
}

// Outside CachedPages, after the dictionary offer is stamped. Only bounded
// classes cross the header. The browser never receives a reflected referrer.
export function observeDocument(
  request: Request,
  url: URL,
  response: Response,
  env: Sink,
  dictionary = PAGE_DICTIONARY,
  arm: DeltaCoding | null = null,
): Response {
  try {
    if (!env.SPECULATION || request.method !== "GET" || response.status !== 200) return response;
    const dest = request.headers.get("sec-fetch-dest");
    // Chrome 159 fetches compression dictionaries as same-origin CORS with
    // destination "empty". An ordinary fetch of this exact URL can look identical.
    if (
      dictionary &&
      url.pathname === dictionary &&
      eligible(request, url) &&
      (dest === "dictionary" ||
        (dest === "empty" && request.headers.get("sec-fetch-site") === "same-origin" && request.headers.get("sec-fetch-mode") === "cors"))
    ) {
      const coding = response.headers.get("content-encoding") || "unknown";
      env.SPECULATION.writeDataPoint({
        indexes: ["dictionary"],
        blobs: ["dictionary", versionBlob(env), engine(request), codings.includes(coding) ? coding : "unknown"],
        doubles: transferSize(response),
      });
      return response;
    }
    if (dest !== "document" || !response.headers.get("content-type")?.startsWith("text/html") || !eligible(request, url)) return response;
    const purpose = request.headers.get("sec-purpose") || "";
    const kind = /prerender/i.test(purpose) ? "prerender" : /prefetch/i.test(purpose) ? "prefetch" : "direct";
    const labels = request.headers
      .get("sec-speculation-tags")
      ?.split(",")
      .map((t) => t.trim());
    const tier = tiers.filter((t) => labels?.includes(JSON.stringify(t)));
    const trigger = kind !== "direct" && tier.length === 1 ? kind + "-" + tier[0] : kind;
    const tag = tagFromAvailableDictionary(request.headers.get("available-dictionary"));
    const family = parseFamilyDictionary(dictionary.slice(3));
    const ready = !tag ? "none" : family && tag.startsWith(family) ? "family" : "other";
    const coding = response.headers.get("content-encoding") || "unknown";
    const dims = [
      source(request, url),
      group(url.pathname),
      trigger,
      ready,
      response.headers.get("link")?.includes('rel="compression-dictionary"') ? "offer" : "skip",
      codings.includes(coding) ? coding : "unknown",
    ];
    const version = versionBlob(env);
    // Restrict codec comparisons to unqualified offers of BOTH codings.
    const choice = arm ? "trial-" + arm : dualOffer(request) ? "both" : "other";
    const out = new Response(response.body, response);
    if (arm) {
      out.headers.set("cdn-cache-control", "no-store");
      env.SPECULATION.writeDataPoint({ indexes: ["codec-arm"], blobs: ["codec-arm", dims[1], version, engine(request), arm, dims[5]], doubles: [1] });
    }
    out.headers.append("server-timing", 'delivery;desc="' + [...dims, version, choice].join("|") + '"');
    if (trigger !== "direct") {
      env.SPECULATION.writeDataPoint({
        indexes: ["proposal"],
        blobs: ["proposal", ...dims, version, engine(request)],
        doubles: transferSize(response),
      });
    }
    return out;
  } catch {
    return response;
  }
}

const classes = [
  ["navigate", "reload", "back_forward", "prerender"],
  ["network", "cached", "prefetch", "prerender"],
  ["mobile", "desktop", "unknown"],
  ["yes", "no", "unknown", "held"],
];
export function deliveryPoint(body: string, request: Request) {
  const data = asRecord(JSON.parse(body));
  const dims = asText(data?.context)?.split("|");
  const token = dims?.pop();
  const arm = token === "trial-dcb" ? "dcb" : token === "trial-dcz" ? "dcz" : "";
  const choice = arm ? "both" : token;
  if (choice !== "both" && choice !== "other") return null;
  const version = dims?.pop();
  if (!dims || dims.length !== fields.length || !version || !/^([a-f0-9]{8}|dev)$/.test(version) || !fields.every((choices, i) => choices.includes(dims[i])))
    return null;
  if (arm && (!pages.includes(dims[1]) || dims[2] !== "direct" || dims[3] !== "family")) return null;
  const extra = asText(data?.view)?.split("|");
  if (!extra || extra.length !== classes.length || !classes.every((choices, i) => choices.includes(extra[i]))) return null;
  const actual = asText(data?.coding);
  if (actual && codings.includes(actual)) dims[5] = actual;
  const values = data?.values;
  // depth (0 unknown, 8+ saturated), encoded, decoded, response ms,
  // navigation to headers ms, first paint from activation ms (-1 missing).
  const limits = [8, 10000000, 50000000, 60000, 60000, 60000];
  if (!Array.isArray(values) || values.length !== limits.length) return null;
  const nums: number[] = [];
  for (const [i, max] of limits.entries()) {
    const n = values[i];
    if (!Number.isSafeInteger(n) || n < (i === 5 ? -1 : 0) || n > max) return null;
    nums.push(n);
  }
  const [depth, bytes, raw, download, headers, paint] = nums;
  return {
    indexes: ["view"],
    blobs: [
      "view",
      ...dims,
      version,
      engine(request),
      ...extra,
      String(depth),
      choice,
      raw < 16384 ? "small" : raw < 65536 ? "medium" : "large",
      ...(arm ? [arm] : []),
    ],
    doubles: [1, bytes, raw, download, headers, Math.max(0, paint), paint >= 0 ? 1 : 0, bytes > 0 ? 1 : 0],
  };
}

export async function handleDelivery(request: Request, env: Sink) {
  try {
    const url = new URL(request.url);
    if (
      request.method === "POST" &&
      eligible(request, url) &&
      request.headers.get("origin") === url.origin &&
      request.headers.get("sec-fetch-site") === "same-origin"
    ) {
      const body = await cappedRequestBody(request, 384);
      const point = body && deliveryPoint(await body.text(), request);
      if (point) env.SPECULATION.writeDataPoint(point);
    }
  } catch {
    /* Telemetry never blocks a navigation. */
  }
  return new Response(null, { status: 204, headers: { "cache-control": "no-store" } });
}
