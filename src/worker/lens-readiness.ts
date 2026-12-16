// lens-readiness.ts — sitemap validation, keyless OpenAPI detection, field
// evidence scoring, and Cloudflare Agent Readiness score parsing for /lens.

import { lensParseRobots } from "./lib/robots.ts";
import { validateLensTarget } from "./lib/public-fetch.ts";
import { parseMcpBody } from "./lib/mcp-protocol.ts";
import type { ReadinessStatus } from "./lib/readiness-status.ts";
import { LENS_BOT_VIEWS, lensProbeUnanswered } from "./lens-probes.ts";

export const CLOUDFLARE_AGENT_READINESS_MCP = "https://isitagentready.com/mcp";
export const CLOUDFLARE_SCORE_REQUEST_ID = "lens-cloudflare-score";
export const CLOUDFLARE_SCORE_TIMEOUT_MS = 9000;
export const CLOUDFLARE_SCORE_BODY_CAP = 192 * 1024;
export const CLOUDFLARE_SCORE_TTL = 6 * 60 * 60;

// Cloudflare's public Agent Readiness scanner is an INDEPENDENT input to Lens,
// not a number Lens recreates and then presents as corroboration. The MCP
// answers with Streamable HTTP / SSE today, though JSON is valid too. Parse both
// and retain only the normalized level: a third party's complete report neither
// belongs in our response contract nor in KV.
export function lensParseCloudflareAgentScore(body, contentType = "") {
  const parsed = parseMcpBody(body, contentType, CLOUDFLARE_SCORE_REQUEST_ID);
  if (!parsed.ok || !parsed.payload.result || parsed.payload.result.isError) return null;
  const { result } = parsed.payload;
  const text = Array.isArray(result.content) ? result.content.map((item) => (item && item.text) || "").join("\n") : JSON.stringify(result);
  const match = text.match(/\bLevel\s+([0-5])\s*\/\s*5(?:\s*(?:--|[-:\u2013\u2014])\s*(?:\*+\s*)?([^\n*]+))?/i);
  if (!match) return null;
  const level = Number(match[1]);
  return {
    available: true,
    level,
    score: level * 20,
    levelName:
      String(match[2] || "")
        .trim()
        .slice(0, 80) || null,
    source: "Cloudflare Agent Readiness",
    sourceUrl: "https://isitagentready.com/",
  };
}

// ── sitemaps ---------------------------------------------------------------
// Is this response actually a sitemap? `probe.ok` alone is not the question,
// and treating it as the question is how this rubric MANUFACTURED passes: a
// site that serves its SPA shell or a soft-404 page at /sitemap.xml answers
// 200 text/html, and every one of those was scored a valid sitemap. A missed
// sitemap is an undercount; an invented one is a lie, so this errs toward
// refusing rather than guessing.
export function lensSitemapVerdict(probe) {
  if (!probe || !probe.ok) {
    return { valid: false, reason: probe && probe.status ? "HTTP " + probe.status : "no response" };
  }
  const body = String(probe.body || "");
  const ct = String(probe.contentType || "").toLowerCase();
  // A .gz sitemap is legal and common, and this probe reads TEXT, so the body
  // in hand is compressed bytes decoded as text. Saying "not sitemap-shaped"
  // about that would be a fabrication about a file we did not read.
  if (/application\/(x-)?gzip|application\/octet-stream/.test(ct) || /\.gz(\?|#|$)/i.test(String(probe.url || ""))) {
    return { valid: false, compressed: true, reason: "compressed sitemap: this probe reads text, so its contents were not verified" };
  }
  if (/<(urlset|sitemapindex)\b/i.test(body)) {
    // `entries` may be precomputed by the caller: the declared-sitemap probe
    // counts before trimming its body, because a 256KB sitemap kept whole would
    // push the discovery blob past DISCOVERY_MAX_BYTES and silently disable the
    // cache for exactly the sites that need it most.
    return { valid: true, kind: "xml", entries: Number.isFinite(probe.entries) ? probe.entries : (body.match(/<url>|<sitemap>/gi) || []).length };
  }
  // sitemaps.org also blesses a plain-text file of one URL per line.
  const lines = body
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length && /text\/plain/.test(ct) && lines.every((l) => /^https?:\/\/\S+$/i.test(l))) {
    return { valid: true, kind: "text", entries: lines.length };
  }
  if (/<html|<!doctype html/i.test(body)) return { valid: false, reason: "HTML at the sitemap URL: a page, not a sitemap" };
  return { valid: false, reason: "answered, but is not sitemap-shaped" };
}

// robots.txt is the AUTHORITY on where a sitemap lives (RFC 9309 §2.2.3);
// /sitemap.xml is a convention and nothing more. Probing only the convention
// called Stripe's real sitemap (/sitemap/sitemap.xml, declared in its
// robots.txt) missing, and it did the same to 13 other sites in the same
// survey — the single largest source of disagreement with Cloudflare's
// scanner, which follows the directive. The declared URL is third-party
// controlled, so it goes through the same SSRF guard every visitor-supplied
// target does.
export function lensSitemapDeclared(robots, origin) {
  if (!robots || !robots.ok) return null;
  const conventional = origin + "/sitemap.xml";
  for (const raw of lensParseRobots(robots.body || "").sitemaps) {
    const v = validateLensTarget(raw);
    if (!v.ok) continue;
    if (v.url === conventional || v.url === conventional + "/") continue;
    return v.url;
  }
  return null;
}

export function lensJsonVerdict(probe, validate): { status: ReadinessStatus; detail: string } {
  // same "did it answer?" rule as lensJsonDoor: a 5xx origin did NOT answer, so it is
  // unknown, not a definitive fail (this used to call a reachable-but-broken 503 a fail,
  // undercounting webBotAuth / the oauth checks that route through here).
  if (lensProbeUnanswered(probe))
    return { status: "unknown", detail: probe && probe.status ? "HTTP " + probe.status + ": probe did not answer" : "probe did not answer" };
  if (!probe.ok) return { status: "fail", detail: "HTTP " + (probe.status || "error") };
  try {
    const json = JSON.parse(probe.body || "");
    return validate(json) ? { status: "pass", detail: "valid JSON shape" } : { status: "fail", detail: "JSON answered, but the expected fields were absent" };
  } catch (_e) {
    return { status: "fail", detail: "answered, but was not valid JSON" };
  }
}

export type LensReadinessCheck = {
  key: string;
  category: string;
  label: string;
  status: ReadinessStatus;
  detail: string;
  optional: boolean;
  countInScore: boolean;
  /** Set only on a check the site has said does not apply to it, which the
   *  grid prints as "n/a" rather than "optional" (lensKeylessDeclaration). */
  notApplicable?: true;
};

// The three authority checks (OAuth discovery, OAuth Protected Resource,
// Auth.md) ask how an agent gets scoped permission to act for a user. A site
// whose API needs no credential at all has nothing to scope, and grading it
// "fix" told it to bolt on OAuth that would guard nothing. aadhar.sh carried
// exactly that, an anonymous flow issuing tokens no endpoint checked, until
// 2026-10-13. The scanners this rubric mirrors have no such verdict, so a
// keyless site cannot score 100 on them.
//
// The evidence is the site's own declaration, never an inference from
// absence: an OpenAPI document whose top-level `security` is an explicit
// empty array, with no security scheme defined and no operation asking for
// one. An omitted `security` stays a fail, since a spec that never mentions
// auth is far more often incomplete than keyless.
export function lensKeylessDeclaration(openapi): string | null {
  if (!openapi || !openapi.ok || openapi.truncated) return null;
  // Parsed once at the boundary; every read below tolerates a wrong shape by
  // landing on the conservative answer (null), never on "keyless".
  let spec: any;
  try {
    spec = JSON.parse(openapi.body || "");
  } catch (_e) {
    return null;
  }
  if (!spec?.openapi && !spec?.swagger) return null;
  if (!Array.isArray(spec.security) || spec.security.length !== 0) return null;
  if (Object.keys(spec.components?.securitySchemes ?? spec.securityDefinitions ?? {}).length) return null;
  const operations: any[] = Object.values(spec.paths ?? {}).flatMap((item) => Object.values(item ?? {}));
  if (operations.some((op) => Array.isArray(op?.security) && op.security.some((req) => Object.keys(req ?? {}).length))) return null;
  return "the site's OpenAPI document declares every operation keyless (security: [])";
}

// What LENS itself observed on the wire. This is intentionally orthogonal to
// the standards checklist below: it asks whether an identified machine got a
// usable answer, whether eight named crawler identities got one too, and whether
// the site offered a machine door. Cloudflare supplies the standards opinion in
// the composite; counting this local mirror again would double-weight it.
// Every field optional, for the same reason lensReadiness's are: each is read
// behind a guard and a scan legitimately produces none of them when the body
// could not be decoded. Required destructuring made a caller that supplies four
// of five fail on the shape rather than the behaviour.
export function lensFieldEvidence({
  status,
  bodyUnreadable,
  anatomy,
  agent,
  botViews,
}: {
  status?: any;
  bodyUnreadable?: any;
  anatomy?: any;
  agent?: any;
  botViews?: any;
}) {
  const components: { key: any; label: any; score: any; detail: any }[] = [];
  const add = (key, label, score, detail) => components.push({ key, label, score, detail });

  const identifiedOk = Number.isFinite(status) && status >= 200 && status < 400 && !bodyUnreadable;
  add(
    "identifiedFetch",
    "identified fetch",
    Number.isFinite(status) ? (identifiedOk ? 100 : 0) : null,
    Number.isFinite(status)
      ? identifiedOk
        ? `HTTP ${status}; the AadharshBot response was readable`
        : `HTTP ${status}; no readable success response`
      : "the identified fetch did not answer",
  );

  const allViews = Array.isArray(botViews) ? botViews : [];
  // Controls (Chrome, curl) exist to prove the instrument got in at all. They are
  // not bot identities, so scoring them here would let a site that serves browsers
  // and refuses every crawler score as though two crawlers had succeeded.
  const views = allViews.filter((bot) => bot && bot.role !== "control");
  const controls = allViews.filter((bot) => bot && bot.role === "control");
  const answered = views.filter((bot) => Number.isFinite(bot && bot.status));
  const successful = answered.filter((bot) => bot.status >= 200 && bot.status < 400 && !bot.blocked && !bot.challenge);
  const scoredTotal = LENS_BOT_VIEWS.filter((p) => p.role !== "control").length;
  const fullSample = views.length === scoredTotal;
  // If no control got a readable response, a crawler 403 is not evidence about
  // crawler policy: nothing this instrument sent got through. Report unknown.
  const controlsPassed =
    controls.length === 0 || controls.some((bot) => Number.isFinite(bot.status) && bot.status >= 200 && bot.status < 400 && !bot.blocked && !bot.challenge);
  add(
    "sampledBots",
    "sampled bot retrieval",
    fullSample && controlsPassed ? Math.round((successful.length / views.length) * 100) : null,
    !fullSample
      ? `${views.length} of ${scoredTotal} bot samples ran; this component stays unknown`
      : !controlsPassed
        ? "no control identity got a readable response, so the crawler samples cannot be read as user-agent policy"
        : `${successful.length} of ${views.length} named bot identities received an unblocked response${answered.length < views.length ? `; ${views.length - answered.length} did not answer` : ""}`,
  );

  const wordCount = anatomy && Number.isFinite(anatomy.wordCount) ? anatomy.wordCount : null;
  const bodyScore = wordCount == null ? null : wordCount >= 40 ? 100 : wordCount > 0 ? 50 : 0;
  add(
    "usableBody",
    "usable response body",
    bodyScore,
    wordCount == null ? "the response body was not parsed" : `${wordCount} words survived the bounded HTTP parse`,
  );

  const strategy = agent && agent.strategy;
  const hasAction = !!(strategy && Array.isArray(strategy.action) && strategy.action.length);
  const hasReadable = !!(strategy && Array.isArray(strategy.readable) && strategy.readable.length);
  const unknownDoors = !!(strategy && Array.isArray(strategy.unknowns) && strategy.unknowns.length);
  const doorScore = !strategy ? null : hasAction ? 100 : hasReadable ? 60 : unknownDoors ? null : 0;
  add(
    "agentDoor",
    "machine door",
    doorScore,
    hasAction
      ? strategy.action.join(", ")
      : hasReadable
        ? strategy.readable.join(", ")
        : unknownDoors
          ? "one or more door probes never answered"
          : "no readable or actionable machine door was found",
  );

  const known = components.filter((component) => Number.isFinite(component.score));
  return {
    overall: known.length === components.length ? Math.round(known.reduce((sum, component) => sum + component.score, 0) / components.length) : null,
    components,
    scoringNote: "Four equally weighted observations. Missing evidence leaves the field score unfinished; it is never reweighted.",
  };
}
