// lens-terms.ts — robots.txt bot scoreboard, Content-Signal, W3C TDMRep,
// enforcement spectrum, and LLM context-economics pricing for /lens.

import { lensParseRobots, lensPathMatch, lensRobotsVerdict } from "./lib/robots.ts";
import { asRecord, asText } from "./lib/parse.ts";

// ── the Terms lens ----------------------------------------------------------
// What this site permits, resists, or charges — per bot, per path. Everything
// below is read from PUBLISHED policy (robots.txt, Content-Signal, TDMRep,
// noai directives) plus what happened to our own identified fetch. The verdicts
// never come from wearing another bot's user-agent. The bot views below do send
// crawler user-agents, unsigned, to show what each is served, and Terms stays
// the source of truth for what a site permits.

// The crawlers worth a scoreboard row: the household names of the agentic web,
// grouped by what they take (a search index / a training corpus / live
// answers). Verdicts are evaluated per-bot against the exact fetched path.
const LENS_BOTS = [
  { ua: "Googlebot", owner: "Google", kind: "search", note: "the classic search index" },
  { ua: "Bingbot", owner: "Microsoft", kind: "search", note: "Bing (and Copilot grounding)" },
  { ua: "GPTBot", owner: "OpenAI", kind: "train", note: "training corpus" },
  { ua: "ClaudeBot", owner: "Anthropic", kind: "train", note: "training corpus" },
  { ua: "Google-Extended", owner: "Google", kind: "train", note: "the Gemini-training consent token" },
  { ua: "Applebot-Extended", owner: "Apple", kind: "train", note: "Apple Intelligence consent token" },
  { ua: "Meta-ExternalAgent", owner: "Meta", kind: "train", note: "Llama training + Meta AI" },
  { ua: "CCBot", owner: "Common Crawl", kind: "train", note: "the open crawl most models started on" },
  { ua: "Bytespider", owner: "ByteDance", kind: "train", note: "famously robots-indifferent" },
  { ua: "Amazonbot", owner: "Amazon", kind: "train", note: "Alexa answers + training" },
  { ua: "OAI-SearchBot", owner: "OpenAI", kind: "answers", note: "the ChatGPT Search index" },
  { ua: "ChatGPT-User", owner: "OpenAI", kind: "answers", note: "live fetch for a user's chat" },
  { ua: "Claude-User", owner: "Anthropic", kind: "answers", note: "live fetch for a user's chat" },
  { ua: "PerplexityBot", owner: "Perplexity", kind: "answers", note: "answer-engine index" },
  { ua: "AadharshBot", owner: "aadhar.sh", kind: "answers", note: "the bot that fetched this page" },
];

// robots.txt parsing + RFC 9309 evaluation live in lib/robots.ts (a second caller,
// /around, OBEYS these on the crawl). Imported above for local use here and
// re-exported so every lens caller and the public export surface stay identical.

// "search=yes,ai-input=yes,ai-train=no" → { search: "yes", ... }
export function lensParseContentSignal(raw) {
  const out = {};
  for (const part of String(raw || "").split(",")) {
    const kv = part.split("=");
    if (kv.length === 2 && kv[0].trim()) out[kv[0].trim().toLowerCase()] = kv[1].trim().toLowerCase();
  }
  return out;
}

// /.well-known/tdmrep.json → the rule governing `path`. The W3C TDMRep CG Final
// Report makes the file an ARRAY of rules, each a `location` (robots.txt-style
// path matching, "/" is site-wide) plus `tdm-reservation`, where 1 reserves
// text and data mining rights and 0 says they are NOT reserved. The first rule
// whose location matches wins. So presence alone says nothing about which way
// the site went: a 0 is an explicit grant, and reading every manifest as an
// opt-out turns an open site into a "signaled" one. A 200 that does not parse
// as an array (an SPA fallback serving HTML at the path) is not a manifest.
export function lensTdmrep(probe, path) {
  if (!probe || !probe.ok) return { present: false };
  const body = String(probe.body || "");
  let rules;
  try {
    rules = JSON.parse(body);
  } catch (_e) {
    return { present: false, invalid: "not JSON" };
  }
  if (!Array.isArray(rules)) return { present: false, invalid: "not a JSON array of rules" };
  const out: Record<string, any> = { present: true, body: body.slice(0, 4000), rules: rules.length, reserved: null, location: null, policy: null };
  const rule = rules.map(asRecord).find((r) => r && asText(r.location) !== null && lensPathMatch(r.location, path || "/"));
  if (!rule) return out;
  const v = rule["tdm-reservation"];
  out.location = rule.location;
  if (v === 1 || v === "1" || v === true) out.reserved = true;
  else if (v === 0 || v === "0" || v === false) out.reserved = false;
  const policy = asText(rule["tdm-policy"]);
  if (out.reserved === true && policy) out.policy = policy.slice(0, 500);
  return out;
}

// assemble the whole terms envelope: scoreboard + signals + price + enforcement
// + the open → signaled → enforced → paid spectrum.
export function lensTerms({ finalUrl, status, headers, body, robots, tdmrep, metaRobots }) {
  let path = "/";
  try {
    const u = new URL(finalUrl);
    path = u.pathname + u.search;
  } catch (_e) {
    // A final URL that won't parse keeps path at /.
  }
  // The terms envelope is assembled tier by tier below (scoreboard, signals,
  // paid, enforcement, directives, tdmrep, spectrum), and each tier is skipped
  // when the site does not carry it. Same reason the inspect accumulator is
  // open: the alternative is a second copy of seven shapes that already exist
  // where they are produced.
  const t: Record<string, any> = { path, robotsPresent: !!(robots && robots.ok) };

  // "absent" (a clean 404) and "unreachable" (timeout / 403 / 5xx) are very
  // different claims — never report unknown terms as no terms.
  const robotsAbsent = !!(robots && !robots.ok && (robots.status === 404 || robots.status === 410));
  t.robotsUnknown = !t.robotsPresent && !robotsAbsent;
  t.robotsError = t.robotsUnknown ? (robots && (robots.error || (robots.status ? "HTTP " + robots.status : null))) || "unreachable" : null;

  const parsed = t.robotsPresent ? lensParseRobots(robots.body || "") : { groups: [], sitemaps: [] };
  t.scoreboard = LENS_BOTS.map((b) => {
    if (t.robotsUnknown) return { ua: b.ua, owner: b.owner, kind: b.kind, note: b.note, verdict: "unknown", matchedUa: null, rule: null };
    const v = lensRobotsVerdict(parsed, b.ua, path);
    return { ua: b.ua, owner: b.owner, kind: b.kind, note: b.note, verdict: v.verdict, matchedUa: v.matchedUa, rule: v.rule };
  });
  t.signals = parsed.groups.filter((g) => g.signal).map((g) => ({ agents: g.agents, raw: g.signal, parsed: lensParseContentSignal(g.signal) }));

  // price signals on the fetched response: HTTP 402, Cloudflare pay-per-crawl
  // headers, an x402 payment envelope in the body.
  const crawlerHeaders = {};
  for (const k in headers) if (/^crawler-/i.test(k)) crawlerHeaders[k] = headers[k];
  t.paid = { http402: status === 402, crawlerHeaders, x402: null };
  if (status === 402 && body) {
    try {
      const j = JSON.parse(body);
      if (j && (j.x402Version != null || j.accepts)) t.paid.x402 = JSON.stringify(j, null, 2).slice(0, 6000);
    } catch (_e) {
      // A 402 body that isn't JSON carries no x402 envelope, so x402 stays null.
    }
  }

  // enforcement: what actually happened to our identified, signed fetch.
  const challenged = headers["cf-mitigated"] === "challenge" || /_cf_chl_opt|challenge-platform|<title>Just a moment/i.test(String(body || "").slice(0, 6000));
  t.enforcement = { status, challenged, blocked: challenged || status === 401 || status === 403 || status === 451 };

  const xRobotsTag = headers["x-robots-tag"] || null;
  t.directives = { metaRobots: metaRobots || null, xRobotsTag, noai: /noai|noimageai/i.test((metaRobots || "") + " " + (xRobotsTag || "")) };
  t.tdmrep = lensTdmrep(tdmrep, path);

  // the spectrum: strongest tier present wins; reasons list everything found.
  // Nuance: an all-yes Content-Signal (or naming bots only to allow them) is an
  // explicit GRANT — that keeps the site at "open", just deliberately so.
  const reasons: { tier: string; why: string }[] = [];
  const named = t.scoreboard.filter((b) => b.matchedUa && b.matchedUa !== "*");
  const blocked = t.scoreboard.filter((b) => b.verdict === "block");
  const restrictiveSignals = t.signals.some((s) => Object.values(s.parsed).some((v) => v !== "yes"));
  if (t.paid.http402) reasons.push({ tier: "paid", why: "answered 402 Payment Required" + (t.paid.x402 ? " with an x402 payment envelope" : "") });
  if (Object.keys(crawlerHeaders).length)
    reasons.push({ tier: "paid", why: "advertises pay-per-crawl price headers (" + Object.keys(crawlerHeaders).join(", ") + ")" });
  if (t.enforcement.challenged) reasons.push({ tier: "enforced", why: "served a bot challenge to our identified fetch" });
  else if (t.enforcement.blocked) reasons.push({ tier: "enforced", why: "refused our identified fetch with HTTP " + status });
  if (blocked.length)
    reasons.push({ tier: "signaled", why: "robots.txt blocks " + blocked.length + " of " + t.scoreboard.length + " scoreboard crawlers for this path" });
  if (named.length && !blocked.length)
    reasons.push({
      tier: "open",
      why: "robots.txt names " + named.length + " scoreboard crawler" + (named.length > 1 ? "s" : "") + " explicitly, all allowed",
    });
  if (t.signals.length)
    reasons.push(
      restrictiveSignals
        ? { tier: "signaled", why: "declares restrictive Content-Signal preferences in robots.txt" }
        : { tier: "open", why: "declares Content-Signal preferences, all yes: explicitly open, in writing" },
    );
  if (t.directives.noai) reasons.push({ tier: "signaled", why: "sets a noai directive (meta robots / X-Robots-Tag)" });
  if (t.tdmrep.reserved === true)
    reasons.push({
      tier: "signaled",
      why: "reserves text and data mining rights for this path (TDMRep tdm-reservation 1" + (t.tdmrep.policy ? ", with a TDM policy" : "") + ")",
    });
  else if (t.tdmrep.reserved === false)
    reasons.push({
      tier: "open",
      why: "declares text and data mining rights not reserved for this path (TDMRep tdm-reservation 0), explicitly open, in writing",
    });
  else if (t.tdmrep.present) reasons.push({ tier: "open", why: "publishes a TDMRep manifest with no rule for this path, so TDM reservation is unset" });
  if (t.robotsUnknown) reasons.push({ tier: "open", why: "robots.txt could not be read (" + t.robotsError + "): robots terms unknown, not absent" });
  const order = ["open", "signaled", "enforced", "paid"];
  t.spectrum = {
    tier: reasons.reduce((top, r) => (order.indexOf(r.tier) > order.indexOf(top) ? r.tier : top), "open"),
    reasons: reasons.length ? reasons.map((r) => r.why) : ["no machine terms found: any bot may read anything here, free"],
  };
  return t;
}

// ── context economics --------------------------------------------------------
// What reading this page costs a machine, per representation it could ingest.
// The semantic web asked publishers to structure content up front; LLMs won by
// brute-force reading the human HTML instead — this is that choice, priced.
//
// chars-per-token calibrated 2026-07 against o200k_base on real pages
// (stripe.com 584KB, wikipedia Semantic_Web, daringfireball, aadhar.sh;
// size-weighted): raw HTML ≈ 2.9 (minified script-heavy markup tokenizes
// brutally — stripe hit 2.5), stripped text ≈ 4.5, markdown ≈ 3.9.
// Estimates, and the UI labels them ≈.
const LENS_CPT = { html: 3.0, text: 4.5, markdown: 3.9 };
// reference input prices, USD per million tokens, last checked 2026-08-14 against
// each vendor's own pricing page. Ordered most to least expensive, because the
// first entry is the headline the cost table and the agent trace both quote.
// Sonnet 5 is listed at its STANDARD $3.00, not the $2.00 introductory rate that
// runs to 2026-08-31: a page pricing somebody else's HTML should not quote a
// number that expires in a fortnight.
const LENS_RATES = [
  { model: "Claude Sonnet 5", usdPerMtok: 3.0 },
  { model: "Claude Haiku 4.5", usdPerMtok: 1.0 },
  { model: "GPT-5.6 Luna", usdPerMtok: 0.2 },
];

/**
 * Every tier is optional: an HTML page prices html/text/markdown/outline, a
 * non-HTML text body prices raw alone, and add() skips whatever is absent.
 */
export function lensCost({
  html,
  text,
  markdown,
  headings,
  raw,
}: {
  html?: number;
  text?: number;
  markdown?: number;
  headings?: Array<{ level: number; text: string }>;
  raw?: number;
}) {
  const tiers: { key: any; label: any; note: any; chars: number; tokens: number }[] = [];
  const add = (key, label, note, chars, cpt) => {
    if (chars > 0) tiers.push({ key, label, note, chars, tokens: Math.round(chars / cpt) });
  };
  add("html", "raw HTML", "what a naive scraper puts in context", html, LENS_CPT.html);
  add("text", "stripped text", "tags dropped, structure lost", text, LENS_CPT.text);
  add("markdown", "markdown", "the AI-view rendering below", markdown, LENS_CPT.markdown);
  if (headings && headings.length) {
    const outline = headings.map((h) => "#".repeat(h.level) + " " + h.text).join("\n");
    add("outline", "outline", "headings only, what an efficient agent asks for first", outline.length, LENS_CPT.markdown);
  }
  add("raw", "raw body", "served as-is, already machine-shaped", raw, LENS_CPT.text);
  return tiers.length ? { tokenizer: "o200k_base, calibrated estimate", checked: "2026-08", rates: LENS_RATES, tiers } : null;
}
