import { LENS_FETCH_TIMEOUT_MS } from "./lib/api-limits.ts";
import { BOT_UA, withBotPolicyCache } from "./lib/botauth.ts";
import { cachedRender } from "./lib/cache.ts";
import { CANONICAL_HOST } from "./lib/const.ts";
import { privateHostBlocked, validateLensTarget } from "./lib/public-fetch.ts";
import { unsafeHtml } from "./lib/html.ts";
import { lensParseRobots, lensPathMatch, lensRobotsVerdict } from "./lib/robots.ts";
import { lunaPage } from "./lib/chrome.ts";
import { esc, forMethod, jsonResponse } from "./lib/http.ts";
import { span } from "./lib/trace.ts";
import { documentTally, runBrowserAction } from "./lens-render.ts";
import { LensArgsRefusal, defineLens, lensErrorText, lensSha256Hex, lensStatusPayload, policyHeaders } from "./lens-pipeline.ts";
import { lensRecipe, lensRecipeCatalog, lensRecipeIds, lensRecipeNonce, lensRecipeReceipt, lensRecipeScript } from "./lens-recipes.ts";
import { EXECUTION_META, executionChecks } from "./lib/agent-execution.ts";
import type { ReadinessStatus } from "./lib/readiness-status.ts";
import { asRecord, asText } from "./lib/parse.ts";
import { analyzeLensDocument, lensText, lensTextPreview } from "./lens-document.ts";
export { lensBody, lensReplaceElements, LENS_ELEMENTS, lensMarkdown, lensText } from "./lens-document.ts";
import { subrequestLimitIn } from "./lib/budget.ts";
import { classifyWalls } from "./lens-walls.ts";
import { lensNeed } from "./lens-need.ts";
import { LENS_GLOSSARY, LENS_SPELLINGS } from "./lens-glossary.ts";
import { LENS_DONE_CSS, LENS_SHELL_CSS, LENS_VS_DONE_CSS, LENS_WAIT_CSS } from "./lens-css.ts";
import {
  lensAboutPanel,
  lensBrowserFragment,
  lensHumanFragment,
  lensMachineFragment,
  lensScriptJson,
  lensStateOfWebPanel,
  lensStateOfWebRail,
  lensStatusFragment,
  lensVsHost,
  renderLensVsFragment,
} from "./lens-fragments.ts";
import { lensCost, lensTdmrep, lensTerms } from "./lens-terms.ts";
import {
  FAN_OUT,
  discoveryBoard,
  discoveryScope,
  lensAgentDoors,
  lensDetectDictionary,
  lensDetectWebmcp,
  lensFetch,
  lensFetchAsBot,
  lensProbe,
  lensProbeAgentsMd,
  lensProbeBotViews,
  lensProbeDnsAid,
  lensProbeEch,
  lensProbeMcp,
  lensProbeMdNego,
  lensReadCapped,
  probeErrorText,
  probeSignal,
  runOriginDiscovery,
  safeHost,
  svcbHasEch,
} from "./lens-probes.ts";
import type { DiscoveryBoard, DiscoveryOpts, DiscoveryPayload, OriginDiscovery } from "./lens-probes.ts";
import {
  CLOUDFLARE_AGENT_READINESS_MCP,
  CLOUDFLARE_SCORE_BODY_CAP,
  CLOUDFLARE_SCORE_REQUEST_ID,
  CLOUDFLARE_SCORE_TIMEOUT_MS,
  CLOUDFLARE_SCORE_TTL,
  lensFieldEvidence,
  lensJsonVerdict,
  lensKeylessDeclaration,
  lensParseCloudflareAgentScore,
  lensSitemapDeclared,
  lensSitemapVerdict,
} from "./lens-readiness.ts";
import type { LensReadinessCheck } from "./lens-readiness.ts";

// Re-export modularized helpers so every Worker caller and contract test
// importing from ./lens.ts keeps its exact surface.
export {
  FAN_OUT,
  discoveryScope,
  lensAgentDoors,
  lensDetectWebmcp,
  lensFetch,
  lensFetchAsBot,
  lensFieldEvidence,
  lensKeylessDeclaration,
  lensParseCloudflareAgentScore,
  lensParseRobots,
  lensPathMatch,
  lensProbe,
  lensProbeDnsAid,
  lensProbeMcp,
  lensReadCapped,
  lensRobotsVerdict,
  lensSitemapDeclared,
  lensSitemapVerdict,
  lensTdmrep,
  lensTerms,
  svcbHasEch,
};

// One alternation per set of terms still unmarked, in LENS_SPELLINGS order. At a
// given position the regex engine tries the alternatives in that order, so the
// longer spelling claims a tie exactly as the per-term scan did, and the leftmost
// position still wins because the engine tries positions left to right. Measured
// 2026-11-03 under bun: 15.3 us per call on a typical finding sentence with a
// regex per spelling (63 of them, each re-run after every marked term).
// Cached per (only, marked) pair: a report marks a handful of terms, so the
// distinct sets stay few.
type GlossPass = { re: RegExp; keyOf: Map<string, string> };
const GLOSS_PASSES = new Map<string, GlossPass | null>();
function glossPass(only: readonly string[] | undefined, seen: ReadonlySet<string>): GlossPass | null {
  const id = (only ? only.join(",") : "*") + "|" + [...seen].sort().join(",");
  let pass = GLOSS_PASSES.get(id);
  if (pass !== undefined) return pass;
  const keyOf = new Map<string, string>();
  for (const [key, spelling] of LENS_SPELLINGS) {
    if (seen.has(key) || (only && only.indexOf(key) === -1) || keyOf.has(spelling)) continue;
    keyOf.set(spelling, key);
  }
  const alternatives = [...keyOf.keys()].map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  pass = alternatives.length ? { re: new RegExp("(^|[^\\w.-])(" + alternatives.join("|") + ")(?!\\w)(?!\\.\\w)"), keyOf } : null;
  GLOSS_PASSES.set(id, pass);
  return pass;
}

// ONE LEFT-TO-RIGHT PASS OVER THE SOURCE, and that is the load-bearing part
// rather than a style preference. The old version looped the terms and re-matched
// against its own accumulating OUTPUT, so every tag it inserted became fair game
// for the next term. That was harmless only while no term's spelling appeared
// inside another term's markup, and it stopped being harmless the moment
// "agent-card" joined a glossary that already had "agent": the emitted
// data-t="agent-card" contains "agent", the leading guard admits a quote and the
// trailing one deliberately admits a hyphen, so the second pass wrapped a fragment
// of the first pass's attribute and produced nested garbage on screen.
//
// Matching against `src` and emitting into `out` makes that structurally
// impossible: nothing this function writes is ever read back. Attribute VALUES
// are equally safe, which matters because a definition can name another term.
//
// Semantics kept: one definition per key per string, leftmost match wins, and on
// a tie the longer spelling wins (LENS_SPELLINGS is sorted longest-first, so the
// longer one claims the position before the shorter one is tried).
export function glossify(escaped, only?: readonly string[]) {
  const src = String(escaped);
  const seen = new Set<string>(); // one definition per string, not one per spelling
  let out = "";
  let pos = 0;
  for (;;) {
    const pass = glossPass(only, seen);
    const m = pass && src.slice(pos).match(pass.re);
    if (!pass || !m || m.index === undefined) break;
    const key = pass.keyOf.get(m[2]);
    if (key === undefined) throw new Error(`glossify: "${m[2]}" matched but names no glossary term`);
    const best = { at: pos + m.index + m[1].length, key, text: m[2] };
    seen.add(best.key);
    // The title is the no-JS / touch fallback and what a screen reader reads.
    // On a hover-capable pointer the client strips it the moment the richer
    // surface is live, so the two tips never stack on one word.
    out +=
      src.slice(pos, best.at) +
      '<abbr class="lx-term" data-t="' +
      esc(best.key) +
      '" title="' +
      esc(LENS_GLOSSARY[best.key].plain) +
      '">' +
      best.text +
      "</abbr>";
    pos = best.at + best.text.length;
  }
  return out + src.slice(pos);
}

// How many bytes of a document lens will PARSE, as distinct from how many it
// will fetch (2MB, in lensInspectInner). See the measured table at the parse phase: the
// regex chains run ~32ms/MB, so this constant is the single knob that decides
// whether a scan fits a CPU ceiling.
//
// 256 KB (~8ms) bounds the worst case without touching the median page. Drop it
// to 64 KB (~3.2ms) to fit the Workers FREE plan's 10ms-per-invocation ceiling,
// which leaves headroom for everything else in the request.
export const LENS_PARSE_CAP = 256 * 1024;

// The cap a scan actually uses. LENS_PARSE_KB overrides it per deployment, so
// moving lens onto the free plan is a var flip (LENS_PARSE_KB: "64"), and the
// 8 KB floor keeps a typo like "1" from disabling parsing. Unset, zero, or not a
// number means the default, and that arm is a real branch on purpose: the parse
// phase's note records the `||` version that pinned every scan to 8 KB.
export function lensParseCap(env: { LENS_PARSE_KB?: unknown } | undefined): number {
  const overrideKb = Number(env?.LENS_PARSE_KB) || 0;
  return overrideKb > 0 ? Math.max(8, overrideKb) * 1024 : LENS_PARSE_CAP;
}

// Browser Run's FREE plan allows one Quick Action every 10 seconds ACCOUNT-WIDE
// (6/min), 3 concurrent browsers, and 10 minutes of browser time a day.
// Measured 2026-08-06: two Quick Actions ~2s apart, and the second came back
// 429. lens-pipeline.ts sizes the per-IP ceilings against it.
export const BROWSER_FREE_PLAN = { perMinute: 6, perDayMinutes: 10, concurrent: 3 };

// The budgets, the cache helpers and the request pipeline live in
// lens-pipeline.ts since 2026-10-02, where every lens door runs through one
// ordered sequence of validate, cache, budget and run. Re-exported here because
// the contract suite and the auxiliary modules have always read them from this
// file.
//
// A rate limit counts INVOCATIONS; the subrequest cap counts what one invocation
// spends, and on Workers Free that is 50, KV and Cache API included (gotcha 36).
// Measured with counting stubs (contract-lens-compare-stays-under-the-
// subrequest-cap): a cold single scan is 46 (robots gate 3, page 1, doors cache
// 2, fan-out 29, Markdown negotiation 1, bot views 10), so four redirect hops
// are all the slack it has. A cold compare was 72 until discoveryBoard let one
// side run live per invocation; it is 41 now, and 42 when one side is cached.
export { LENS_BUDGETS, budgetMessage, lensPngHeaders, lensSha256Hex } from "./lens-pipeline.ts";

// ── /lens — "the other web" -----------------------------------------------
// A URL goes in; what a MACHINE sees comes out, one lens per question
// (LENS_TAB_ORDER lists them), among them page anatomy (raw HTML, headers, headings, stripped text), structured/semantic
// data (JSON-LD, microdata, RDFa, microformats, OG/Twitter), the LLM/AI view
// (a markdown rendering + crawler directives), the TERMS the site sets for
// machines (per-bot robots verdicts, Content-Signal, price + enforcement,
// the open → signaled → enforced → paid spectrum), and site-level discovery
// files (robots.txt, sitemap.xml, llms.txt, feeds). The fetch is server-side
// (CORS blocks the browser), guarded against SSRF, capped in time + size, and
// made honestly as AadharshBot. Engine here; the /lens page (handleLens) is the UI.

// /lens — the SSR shell: IE6 address bar, a Human/Machine view toggle, the
// lens tabs, two panes, seeded examples. The renderer lives in /lens.js
// (a real static file, cached like nav.js) so it can use normal JS without
// fighting this template literal's ${} and backticks.
// the /lens shell is static when it has no target. A shareable ?url= request is
// intentionally inspected server-side and seeded with the same HTML floor as
// /lens/fetch, so no-JS visitors still get a useful result. The empty shell is
// keyed on the bare path and remains cacheable; targeted inspections are
// private because they spend the crawler budget and contain third-party data.
export async function handleLens(request, env, ctx, url = new URL(request.url)) {
  const target = url.searchParams.get("url");
  const vs = url.searchParams.get("vs");
  if (target && vs) {
    // Head-to-head: ?url=A&vs=B streams the shell before either site is crawled,
    // using the same hold/wait/done sequence as single scans so both targets'
    // I/O stays off TTFB while keeping the no-JS SSR comparison intact.
    const response = await streamLensShell(
      target,
      lensState(url),
      async (signal) => (await compareLensRequest(request, env, ctx, target, vs, signal)).payload,
      { vsValue: vs, signal: request.signal },
    );
    response.headers.set("cache-control", "no-store, must-revalidate");
    response.headers.set("x-content-type-options", "nosniff");
    response.headers.set("x-robots-tag", "noindex");
    return forMethod(request, response);
  }
  if (target) {
    const response = await streamLensShell(target, lensState(url), async (signal) => (await inspectLensRequest(request, env, ctx, url, signal)).payload, {
      signal: request.signal,
    });
    response.headers.set("cache-control", "no-store, must-revalidate");
    response.headers.set("x-content-type-options", "nosniff");
    response.headers.set("x-robots-tag", "noindex");
    return forMethod(request, response);
  }
  // Keep a route-local shell key: the production runtime may not expose
  // CF_VERSION_METADATA, so a deploy can otherwise leave an older shell in
  // the edge cache while the separately served lens.js has already changed.
  return cachedRender(request, env, ctx, "/lens-shell-v4", () => renderLensShell());
}

// One label per lens, shared by the SSR tabs, the SSR machine header, and the
// client (LENS_LABEL in lens.js must match). These are phrased as the question
// each lens answers, not practitioner nouns, so a first-time visitor can read
// the tab row as a menu of questions. The client reads these labels from the buttons.
const LENS_TAB_LABELS = {
  readiness: "Agent-ready?",
  anatomy: "Raw response",
  reader: "Reader's guess",
  wire: "What it costs",
  structured: "What it claims",
  ai: "Model cost",
  terms: "Who's allowed",
  discovery: "Agent doors",
  tools: "What it accepts",
  nlweb: "What it answers",
  markdown: "What agents get",
};

// Tab ORDER is evidence to verdict: raw observation first (the default lens, so
// the first tab is the selected one on load), Agent-ready? last as the capstone.
// `reader` sits second on purpose — it is one reader-mode extractor's opinion of
// the very bytes the tab before it just showed, and the pairing is what makes
// the gap between them legible. The tab strip renders from this array, so the
// order lives in one place rather than in eight hand-written buttons.
//
// `tools` sits directly after `discovery` for the same pairing reason: discovery
// KNOCKS on /mcp and infers a verdict from a status code, and tools walks
// through and reads the catalogue. Door then room.
//
// `wire` sits third for the same pairing reason one step out. The first two tabs
// argue about what the DOCUMENT is; wire is the first tab that is not about the
// document at all, and putting it directly after them is what makes "all of that
// argument was 4% of what the page actually cost you" land.
//
// `nlweb` completes that pairing rather than starting a new one. `discovery`
// knocks on /ask and reads a status code, `tools` walks through /mcp, and this
// walks through /ask: door, room, room. It sits last before the capstone because
// it is the only tab that asks the origin a QUESTION, which is also why it is
// the only one that never fires on its own.
// `markdown` closes the same door-then-room run. The discovery tier already
// knocks on Markdown negotiation and keeps ONE boolean from it: `lensProbeMdNego`
// reads the content-type and cancels the body without ever looking at what came
// back. This walks through, replays the Accept header seven named agent clients
// actually send, and reports which representation each one got. The boolean and
// the tab disagree often enough to be worth both: an origin can flip its
// content-type for a bare `text/markdown` and still hand Claude Code HTML.
export const LENS_TAB_ORDER = ["anatomy", "reader", "wire", "structured", "ai", "terms", "discovery", "tools", "nlweb", "markdown", "readiness"];

function lensState(url) {
  const validViews = ["both", "human", "machine", "browser", "delta"];
  const validLenses = LENS_TAB_ORDER;
  const view = validViews.includes(url.searchParams.get("view")) ? url.searchParams.get("view") : "both";
  // Default lens is the raw observation, not the readiness report. Compare's
  // premise is "one URL, three readers", and the middle pane defaulting to a
  // report card made it page | analysis | render. The score still leads: it
  // rides the verdict strip above the pane. Must match lens.js.
  const lens = validLenses.includes(url.searchParams.get("lens")) ? url.searchParams.get("lens") : "anatomy";
  const counterfactuals = {};
  for (const key of (url.searchParams.get("cf") || "").split(",")) {
    if (["markdown", "semantic", "contract", "authority", "receipt", "dictionary", "ech"].includes(key)) counterfactuals[key] = true;
  }
  return { view, lens, counterfactuals };
}

function lensVsLevelBadge(s) {
  const levelKind = s.level >= 5 ? "ok" : s.level >= 3 ? "" : "warn";
  return (
    '<span class="lx-badge ' +
    levelKind +
    '"' +
    (s.levelNote ? ' title="' + esc(s.levelNote) + '"' : "") +
    ">Level " +
    (s.level == null ? "?" : esc(s.level)) +
    "</span>"
  );
}

export function lensVsFragment(payload) {
  return renderLensVsFragment(payload, lensVsLevelBadge);
}

// One inspection, four doors: /lens/fetch and the SSR shell here, the
// lens_inspect and lens_page MCP tools, and the terminal's lens frame. They
// bill one budget through one spec, so no door can be the cheaper way in.
export const LENS_INSPECT = defineLens({
  budget: "inspect",
  targets: (input: { url?: string | null; phases?: string[]; skipBotViews?: boolean; signal?: AbortSignal }) => input.url || "",
  // Only the options a door asked for reach lensInspect, so /lens/fetch with no
  // ?phases calls it with {} exactly as it always did.
  args: (input) => {
    const opts: { phases?: string[]; skipBotViews?: boolean; signal?: AbortSignal } = {};
    if (input.phases) opts.phases = input.phases;
    if (input.skipBotViews) opts.skipBotViews = true;
    if (input.signal) opts.signal = input.signal;
    return opts;
  },
  run: async ({ target, args, env, request }) => ({ ok: true, value: await lensInspect(target, env, { ...args, signal: args.signal ?? request?.signal }) }),
  onThrow: (e) => ({
    status: 502,
    payload: {
      ok: false,
      error: asRecord(e)?.name === "TimeoutError" ? `The site took too long to answer (${LENS_FETCH_TIMEOUT_MS / 1000}s timeout).` : lensErrorText(e),
    },
  }),
});

async function inspectLensRequest(request, env, ctx, url = new URL(request.url), signal?: AbortSignal) {
  const params = url.searchParams;
  // ?phases=page returns only what derives from the page's own bytes: one
  // subrequest instead of twenty-eight. The UI asks for this first so readiness
  // paints at ~29ms rather than behind a 656ms fan-out, then asks for the rest.
  const phases = params.get("phases") === "page" ? ["page"] : undefined;
  return lensStatusPayload(await LENS_INSPECT.run({ url: params.get("url"), phases, signal }, request, env, ctx));
}

// A dated, source-linked exhibit of where the machine web actually stands, so a
// cold visitor reads every per-URL verdict as a claim about the web, not one
// site's laziness. Hand-maintained; each fact carries a source, and
// LENS_SOW_MONTH dates the whole set. Update it when you refresh the numbers.
//
// One array, two surfaces. `rail` is the always-visible one-liner under the lede
// (lensStateOfWebRail); the full sourced cards live in the dialog behind its "?"
// (lensStateOfWebPanel). Facts without a `rail` key appear in the dialog only, so
// the rail stays one line. Deriving both from the same array is the point: the
// headline number and the sourced claim cannot drift apart.

// The places in the shell a finished scan writes to. Everything around them
// depends on the URL alone, which is what lets streamLensShell send it before
// the scan (or ?url=A&vs=B comparison) has an answer.
type LensFill = { vs?: string; panes: string; status: string; script: string };

function lensVsStatusFragment(value: string, vsValue: string, payload) {
  return payload && payload.ok
    ? "<span><b>Head-to-head</b></span><span>" +
        esc(lensVsHost(value)) +
        " vs " +
        esc(lensVsHost(vsValue)) +
        '</span><span style="margin-left:auto">both fetched server-side as AadharshBot</span>'
    : '<span class="err">Comparison failed:</span> <span>' + esc((payload && payload.error) || "unknown error") + "</span>";
}

function lensFill(initial, state): LensFill {
  const seeded = initial && initial.ok;
  const humanHeader =
    seeded && !initial.framable
      ? 'Human view <span class="lx-mode">Reader</span> <span class="lx-mode-sub">server-rendered readable fallback</span>'
      : "Human view &middot; the live page";
  // The header no longer repeats the lens name: the tab strip sits inside the
  // pane now, so the active tab IS the lens label. Must match renderMachine()
  // and updateModeUi() in src/client/lens.ts or the header rewrites on hydrate.
  const machineHeader = state.view === "delta" ? "Delta view &middot; What changes" : "Machine view";
  const browserHeader = "Browser Run &middot; Rendered";
  return {
    panes: `<section class="lx-pane lx-pane-human" id="lx-human">
        <div class="lx-pane-h" id="lx-human-h">${humanHeader}</div>
        <div class="lx-body" id="lx-human-body">${seeded ? lensHumanFragment(initial) : '<div class="lx-empty">Paste any URL above.<span>You get the page a person sees, the raw file a machine gets instead, and what that difference costs.</span></div>'}</div>
      </section>
      <section class="lx-pane lx-pane-machine" id="lx-machine">
        <div class="lx-pane-h" id="lx-machine-h">${machineHeader}</div>
        <!-- ONE scroller over all three children, so the pane reads top to
             bottom as: everything no tab changes, then the tabs, then only what
             they change. The tab strip is sticky inside it, so it pins to the
             top of the pane the moment you scroll past the static half and the
             lens report never scrolls away from its own controls. -->
        <div class="lx-machine-scroll" id="lx-machine-scroll">
          <!-- The whole machine briefing sits ABOVE the tab strip because no tab
               changes any of it: the score, the agent trace, the observed
               document, the affordance table, the copyable brief and the
               boundaries are one claim about the URL rather than one lens's
               evidence. Under the tabs they read as the pane's body, so
               switching tabs looked like a no-op, with the block they do change
               pushed below several hundred px of unchanging report. Filled by
               renderMachine() in Machine view only; empty (and hidden by
               :empty) everywhere else, including the no-script render. -->
          <div class="lx-machine-top" id="lx-machine-top"></div>
          <!-- The lens tabs live inside the pane they steer. Order is evidence to
               verdict: raw observation first (the default lens, so the first tab is
               the selected one on load), Agent-ready? last as the capstone. -->
          <div class="lx-lenses" role="tablist" aria-label="machine lens">${LENS_TAB_ORDER.map(
            (key) =>
              `<button class="lx-tab${state.lens === key ? " is-on" : ""}" data-lens="${key}" role="tab" aria-selected="${state.lens === key ? "true" : "false"}" aria-controls="lx-machine-body" type="button">${LENS_TAB_LABELS[key]}</button>`,
          ).join("")}</div>
          <div class="lx-body" id="lx-machine-body">${seeded ? lensMachineFragment(initial, state) : '<div class="lx-empty">What the machine actually receives.<span>The raw file, the rules it is handed, and the bill for reading them.</span></div>'}</div>
        </div>
      </section>
      <section class="lx-pane lx-pane-browser" id="lx-browser">
        <div class="lx-pane-h" id="lx-browser-h">${browserHeader}</div>
        <div class="lx-body" id="lx-browser-body">${lensBrowserFragment()}</div>
      </section>`,
    status: initial
      ? lensStatusFragment(initial, state)
      : "<span>Idle. Nothing is fetched until you ask, and then just once, server-side, with no logging.</span>",
    script: initial ? '<script type="application/json" id="lx-initial-data">' + lensScriptJson(initial) + "</script>" : "",
  };
}

// esc() turns every "<" a visitor or a scanned page supplies into an entity, so
// no text in the shell can spell the marker.
const LENS_HOLE = "<!--lens-hole-->";
const LENS_WAIT_ID = "lx-wait";

// The shell for one ?url= scan (or ?url=A&vs=B comparison), sent before the
// scan runs. The page fetch and the probes held the first byte 945 to 2,178 ms
// in production Chrome on 4 sites, against 97 to 501 ms for the idle shell
// (2026-12-26). The status was always 200 here, a refused or failed scan
// included, so sending the headers first decides nothing the scan could have
// changed.
//
// `scan` starts in pull(), so a body cancelled before its first read costs no
// crawl; cancelling mid-scan aborts the signal handed to `scan`.
export async function streamLensShell(
  target: string,
  state,
  scan: (signal: AbortSignal) => Promise<unknown>,
  opts?: { vsValue?: string; signal?: AbortSignal },
): Promise<Response> {
  const vsValue = opts?.vsValue || "";
  const wait = vsValue
    ? `<p class="lx-spin lx-wait" id="${LENS_WAIT_ID}" role="status">Comparing ${esc(target)} and ${esc(vsValue)} as AadharshBot&hellip;<span class="lx-late">Still waiting. A comparison ends within 35 seconds, so past that the connection was cut. <a href="">Try again</a></span></p>`
    : `<p class="lx-spin lx-wait" id="${LENS_WAIT_ID}" role="status">Fetching ${esc(target)} as AadharshBot, then checking its agent surfaces&hellip;<span class="lx-late">Still waiting. A scan ends within 35 seconds, so past that the connection was cut. <a href="">Try again</a></span></p>`;
  const shell = await (vsValue
    ? renderLensShell(
        null,
        state,
        target,
        { vsValue, payload: null },
        { vs: wait + LENS_HOLE, panes: lensFill(null, state).panes, status: LENS_HOLE, script: "" },
      )
    : renderLensShell(null, state, target, null, { panes: wait + LENS_HOLE, status: LENS_HOLE, script: LENS_HOLE }));
  const parts = (await shell.text()).split(LENS_HOLE);
  const encoder = new TextEncoder();
  const abort = new AbortController();
  const parentSignal = opts?.signal;
  const onParentAbort = () => abort.abort(parentSignal?.reason ?? new DOMException("client aborted", "AbortError"));
  if (parentSignal) {
    if (parentSignal.aborted) onParentAbort();
    else parentSignal.addEventListener("abort", onParentAbort, { once: true });
  }
  let cancelled = false;
  const cleanup = () => {
    if (parentSignal) parentSignal.removeEventListener("abort", onParentAbort);
  };
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode(parts[0]));
    },
    async pull(controller) {
      try {
        let payload: unknown;
        try {
          payload = await scan(abort.signal);
        } catch (error) {
          if (cancelled || abort.signal.aborted) return;
          // Only a bug in this Worker lands here: LENS_INSPECT / LENS_COMPARE turn
          // whatever a site does into a payload, and the budget and cache reads
          // swallow their own failures. The headers are gone, so it can't be the
          // dispatcher's 500, and logging it as an error keeps Workers Issues counting it.
          console.error("lens shell: the scan threw after its headers were sent", error);
          payload = { ok: false, error: "The lens failed: " + lensErrorText(error) };
        }
        if (cancelled) return;
        if (vsValue) {
          const [, afterVs, afterStatus] = parts;
          controller.enqueue(
            encoder.encode(
              lensVsFragment(payload) + `<style>${LENS_VS_DONE_CSS}</style>` + afterVs + lensVsStatusFragment(target, vsValue, payload) + afterStatus,
            ),
          );
        } else {
          const [, afterPanes, afterStatus, afterScript] = parts;
          const fill = lensFill(payload, state);
          controller.enqueue(
            encoder.encode(fill.panes + `<style>${LENS_DONE_CSS}</style>` + afterPanes + fill.status + afterStatus + fill.script + afterScript),
          );
        }
        controller.close();
      } finally {
        cleanup();
      }
    },
    cancel() {
      cancelled = true;
      cleanup();
      abort.abort(new DOMException("stream cancelled", "AbortError"));
    },
  });
  return new Response(body, { status: shell.status, headers: shell.headers });
}

export function renderLensShell(initial?, state?, inputValue?, compare?, holes?: LensFill) {
  // defaults must match the client (lens.js) and lensState(), or a plain /lens
  // SSRs one tab and the deferred script silently flips to another on hydrate.
  state = state || {
    view: "both",
    lens: "anatomy",
    counterfactuals: { markdown: false, semantic: false, contract: false, authority: false, receipt: false, dictionary: false, ech: false },
  };
  const seeded = initial && initial.ok;
  const fill = holes ?? lensFill(initial, state);
  // vs mode: the single-scan toolbar and panes stay in the DOM but hidden
  // (.lx-off), so the client can drop back to a normal scan without rebuilding
  // them; #lx-vs holds the head-to-head fragment in their place.
  const vsActive = !!(compare && compare.vsValue);
  const vsValue = (compare && compare.vsValue) || "";
  const examples = [
    ["aadhar.sh", "https://aadhar.sh/"],
    ["a hand-built blog", "https://daringfireball.net/"],
    ["a modern marketing site", "https://stripe.com/"],
    ["a Wikipedia article", "https://en.wikipedia.org/wiki/Semantic_Web"],
    ["a publisher with AI terms", "https://www.nytimes.com/"],
    ["a bot paywall (x402)", "https://aadhar.sh/llms-full.txt"],
    ["the bare minimum", "https://example.com/"],
  ];
  const compareExamples = ["https://stripe.com/", "https://aadhar.sh/"];
  // Delta is the one stateful view (it holds flipped switches), so its segment
  // carries an amber count of the switches currently on. The client keeps the
  // same span current via updateDeltaCount().
  const cfOn = Object.keys(state.counterfactuals || {}).filter((k) => state.counterfactuals[k]).length;
  const value = inputValue || (seeded ? initial.finalUrl || initial.url : "");
  // Mode notes coach, they don't caption: each one asks for a prediction the
  // pane will then confirm or correct. Keep the strings byte-identical to
  // MODE_NOTE in src/client/lens.ts or the note visibly rewrites on hydrate.
  const modeNote =
    state.view === "human"
      ? "Human is the page as a person receives it. Every other view subtracts the person."
      : state.view === "machine"
        ? "Machine is an evidence-first briefing. Read claims first, then check each against its evidence."
        : state.view === "browser"
          ? "Browser Run renders after JavaScript beside HTTP. Disagreement reveals a JS dependency."
          : state.view === "delta"
            ? "Delta toggles hypothetical infrastructure. Predict, flip, check."
            : "Compare puts Human, HTTP Machine, and Browser Run side by side. Predict the machine pane; the miss is the lesson.";
  const lensDescription =
    "Paste any URL and compare the human page with observed bot access, Cloudflare's standards level, Readability content recovery, raw HTML, structured data, machine terms, and agent doors.";
  return lunaPage({
    title: "The Other Web · aadhar.sh",
    path: "The Other Web",
    route: "/lens",
    width: 980,
    description: lensDescription,
    // Link unfurls. The card is pre-baked by tools/photos/gen-og-cards.ts (OG_ONLY=lens):
    // a live scan of stripe.com with the dollar verdict and the 29pt readiness
    // score visible, floated on Bliss like every other card on the site. The
    // scanned ?url= variants share the shell card — a per-scan card would need
    // an on-the-fly render, and X's fetcher hits once, caches, and won't wait.
    // Absolute URLs because card fetchers don't resolve relative ones.
    head: unsafeHtml(`<meta property="og:type" content="website">
<meta property="og:site_name" content="aadhar.sh">
<meta property="og:title" content="The Other Web: how machines read a URL">
<meta property="og:description" content="${esc(lensDescription)}">
<meta property="og:url" content="https://${CANONICAL_HOST}/lens">
<meta property="og:image" content="https://${CANONICAL_HOST}/og/lens.jpg">
<meta property="og:image:width" content="1200">
<meta property="og:image:height" content="630">
<meta property="og:image:alt" content="A Windows XP browser window showing one URL three ways at once: the page a person sees, the evidence a machine can recover, and a rendered snapshot.">
<meta name="twitter:card" content="summary_large_image">
`),
    // The bare shell is the site's flagship machine-web page and should be
    // indexable — an agent reading llms.txt now finds /lens listed there. Only a
    // targeted ?url= scan gets x-robots-tag: noindex (handleLens sets it), since
    // that response spends the crawl budget and carries third-party data.
    robots: "index, follow",
    css:
      LENS_SHELL_CSS +
      `/*min*/
.lx-level-note { margin:-3px 0 9px; padding:5px 8px; border-left:3px solid oklch(66% 0.13 250); background:oklch(97% 0.02 250); color:oklch(40% 0.05 255); font-size:var(--text-micro); }
.lx-trace-line.no span:last-child, .lx-trace-line.warn span:last-child { color:var(--green-95); }
` +
      (holes ? LENS_WAIT_CSS : ""),
    body: unsafeHtml(`
    <h1>The Other Web</h1>
    <p class="lx-lede">Every page has two audiences: the person looking at it and the machine reading over their shoulder. The semantic web asked publishers to mark meaning; today's models scrape the human page; the next web must decide how machines act. Paste one URL to compare the human page, the HTTP response, and the browser-rendered result. Fetched server-side, honestly, as <a href="/bot">AadharshBot</a>.</p>
    ${lensStateOfWebRail(glossify)}
    <!-- both "?" triggers open a <dialog> through script, so with JS off they are
         buttons that do nothing. The rail's numbers are plain SSR'd text and stay.
         Same honesty rule as the homepage's no-JS photo and playlist notes. -->
    <noscript><style>.lx-sow-q,.lx-sow-open{display:none}</style></noscript>

    <form class="lx-addr" id="lx-form" action="/lens" method="get">
      <span class="lx-globe" aria-hidden="true"></span>
      <label class="lx-addr-label" for="lx-url">Address</label>
      <input id="lx-url" class="lx-url" type="text" name="url" value="${esc(value)}" inputmode="url" placeholder="https://example.com  ·  paste any URL" autocomplete="off" spellcheck="false"
             title="Any http(s) URL. This server fetches it as AadharshBot and shows you what came back.">
      <button class="lx-go" type="submit">Go</button>
      <button class="lx-go lx-vs-toggle" type="button" id="lx-vs-toggle" title="Compare two sites through one rubric" aria-expanded="${vsActive ? "true" : "false"}" aria-controls="lx-addr-vs">vs&hellip;</button>
    </form>
    <!-- the second address row. Its input belongs to the form above
         (form=/name=), so with JS off a filled row still submits ?url=&vs= and
         the server renders the comparison — the same no-JS floor single scans
         get. The toggle button only reveals the row, so it stays JS-gated. -->
    <div class="lx-addr lx-addr-vs${vsActive ? "" : " lx-off"}" id="lx-addr-vs">
      <span class="lx-globe" aria-hidden="true"></span>
      <label class="lx-addr-label" for="lx-url-vs">vs</label>
      <input id="lx-url-vs" class="lx-url" type="text" form="lx-form" name="vs" value="${esc(vsValue)}" inputmode="url" placeholder="https://the-other-site.com  ·  head-to-head, one rubric" autocomplete="off" spellcheck="false"
             title="A second URL. Both are scanned against one rubric, side by side.">
      <button class="lx-go lx-vs-toggle" type="button" id="lx-vs-close" title="Back to a single scan">&#215;</button>
    </div>
    <div class="lx-chips">
      <span class="lx-chips-label">Try:</span>
      ${examples.map(([label, target]) => `<a class="lx-chip" data-url="${esc(target)}" href="/lens?${esc(new URLSearchParams({ url: target }).toString())}">${esc(label)}</a>`).join("")}
      <a class="lx-chip" data-vs-pair="${esc(compareExamples.join("|"))}" href="/lens?${esc(new URLSearchParams({ url: compareExamples[0], vs: compareExamples[1] }).toString())}">stripe.com vs aadhar.sh</a>
    </div>

    <div class="lx-toolbar is-${state.view}${vsActive ? " lx-off" : ""}" id="lx-toolbar">
      <!-- Ordered by DENSITY, cheapest to read first. Compare is last because it
           is three panes at once and reads as a wall to somebody arriving cold;
           it was first here until 2026-08-14. It is still the DEFAULT view
           (view=both), so the selected segment sits at the END of the strip on
           load: order says what to reach for next, not what opens.
           NB: no backticks in this comment. It lives inside a JS template
           literal, so one would end the string mid-file and the build would
           fail on a line that looks fine (docs/GOTCHAS.md gotcha 19). -->
      <div class="lx-view" role="radiogroup" aria-label="page mode">
        <button class="lx-seg${state.view === "human" ? " is-on" : ""}" data-view="human" role="radio" aria-checked="${state.view === "human" ? "true" : "false"}" type="button">Human</button>
        <button class="lx-seg${state.view === "machine" ? " is-on" : ""}" data-view="machine" role="radio" aria-checked="${state.view === "machine" ? "true" : "false"}" type="button">Machine</button>
        <button class="lx-seg${state.view === "browser" ? " is-on" : ""}" data-view="browser" role="radio" aria-checked="${state.view === "browser" ? "true" : "false"}" type="button">Browser</button>
        <button class="lx-seg${state.view === "delta" ? " is-on" : ""}" data-view="delta" role="radio" aria-checked="${state.view === "delta" ? "true" : "false"}" type="button">Delta<span class="lx-seg-n" id="lx-delta-n">${cfOn || ""}</span></button>
        <button class="lx-seg${state.view === "both" ? " is-on" : ""}" data-view="both" role="radio" aria-checked="${state.view === "both" ? "true" : "false"}" type="button">Compare</button>
      </div>
    </div>
    <div class="lx-mode-note${vsActive ? " lx-off" : ""}" id="lx-mode-note">${modeNote}</div>

    <div class="lx-vs${vsActive ? "" : " lx-off"}" id="lx-vs">${holes?.vs ?? (vsActive ? lensVsFragment(compare.payload) : "")}</div>

    <div class="lx-panes is-${state.view}${vsActive ? " lx-off" : ""}" id="lx-panes">
      ${fill.panes}
    </div>

    <div class="lx-status" id="lx-status" role="status">${holes ? fill.status : vsActive ? lensVsStatusFragment(value, vsValue, compare.payload) : fill.status}</div>
    <footer>&larr; <a href="/">aadhar.sh</a> &middot; <button type="button" class="lx-sow-open" commandfor="lx-abt-dialog" command="show-modal" data-abt-open>a research toy about how machines read the web</button> &middot; <button type="button" class="lx-sow-open" commandfor="lx-sow-dialog" command="show-modal" data-sow-open>the state of the machine web</button> &middot; fetched by <a href="/bot">AadharshBot</a></footer>
    ${lensStateOfWebPanel(glossify)}
    ${lensAboutPanel(LENS_TAB_LABELS, glossify)}
    <div class="lx-tip" id="lx-tip" popover="manual" role="tooltip"></div>
    <script type="application/json" id="lx-glossary">${lensScriptJson(LENS_GLOSSARY)}</script>
    ${fill.script}
`),
    // The idle shell is complete server-rendered HTML, including a native GET form,
    // so it loads only the tiny interaction bootstrap. build.ts hashes the full
    // lens client first, rewrites that exact URL into the bootstrap, then hashes the
    // bootstrap itself. A fresh shell therefore cannot pair with either stale layer.
    // The plain files stay served, short-cached, for dev and stale HTML.
    scripts: unsafeHtml(`<script type="module" src="/lens-boot.js"></script>`),
    holdId: holes ? LENS_WAIT_ID : undefined,
    cache: "public, max-age=60, s-maxage=300",
    headers: {
      // No x-robots-tag here: the bare shell is meant to be indexed. handleLens
      // adds x-robots-tag: noindex for ?url= scans only.
      // /lens embeds arbitrary sites in the Human view, so it needs a looser
      // policy than the site default (which has no frame-src → falls back to
      // default-src 'self' and blocks every cross-origin iframe). This relaxes
      // ONLY frame-src (any https origin, for the live iframe) and img-src
      // (blob: for the Browser Run screenshot, https: for OG-card art);
      // everything else stays locked down. withSecurityHeaders sees a CSP is
      // already present and leaves it alone. frame-ancestors 'none' keeps OTHER
      // sites from embedding /lens itself.
      "content-security-policy":
        "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: https:; connect-src 'self'; font-src 'self'; frame-src https:; child-src https:; frame-ancestors 'none'; base-uri 'self'; form-action 'self'; object-src 'none'; worker-src 'self'",
    },
  });
}

// /lens/fetch?url=… → the stable machine-facing JSON contract.
export async function handleLensFetch(request, env, ctx, url = new URL(request.url)) {
  if (url.searchParams.get("mode") === "cloudflare") {
    return handleLensCloudflareScore(request, env, ctx, url);
  }
  const result = await inspectLensRequest(request, env, ctx, url);
  return jsonResponse(result.payload, result.status, result.headers ?? {});
}

// The cache is read BEFORE the inspect budget now, the order every other lens
// keeps. This route charged first until 2026-10-02, with no comment saying
// why, so a reader whose score was already in KV could still be refused it.
//
// Only an available score is cached. "Could not be read", "did not answer"
// and a thrown fetch all answer 200 with `available: false`, the shape the
// pane already renders, and none of them may sit in KV for six hours.
const LENS_CLOUDFLARE_SCORE = defineLens({
  budget: "inspect",
  targets: (params: URLSearchParams) => params.get("url") || "",
  cache: {
    prefix: "lens:cloudflare-score:",
    ttl: CLOUDFLARE_SCORE_TTL,
    usable: (entry) => !!entry && entry.available === true,
  },
  run: async ({ target }) => {
    const response = await fetch(CLOUDFLARE_AGENT_READINESS_MCP, {
      method: "POST",
      headers: {
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
        "user-agent": BOT_UA,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: CLOUDFLARE_SCORE_REQUEST_ID,
        method: "tools/call",
        params: { name: "scan_site", arguments: { url: target, profile: "all" } },
      }),
      signal: AbortSignal.timeout(CLOUDFLARE_SCORE_TIMEOUT_MS),
    });
    const capped = await lensReadCapped(response, CLOUDFLARE_SCORE_BODY_CAP);
    const parsed = response.ok && !capped.truncated ? lensParseCloudflareAgentScore(capped.text, response.headers.get("content-type") || "") : null;
    if (!parsed) {
      return {
        ok: false,
        status: 200,
        outcome: "unreadable",
        payload: { ok: true, available: false, error: response.ok ? "Cloudflare's score could not be read." : "Cloudflare's scanner did not answer." },
      };
    }
    // Only the normalized level is kept: a third party's complete report
    // belongs neither in our response contract nor in KV.
    return { ok: true, value: parsed };
  },
  onThrow: () => ({ status: 200, payload: { ok: true, available: false, error: "Cloudflare's scanner is unavailable right now." } }),
});

function handleLensCloudflareScore(request, env, ctx, url = new URL(request.url)) {
  return LENS_CLOUDFLARE_SCORE.handle(request, env, ctx, url);
}

// How long a render waits for the page to settle, shared by /lens/shot and
// /lens/browser so the two cannot drift into disagreeing about what "rendered"
// means.
//
// `networkidle0` (ZERO in-flight connections for 500ms) was the setting here
// until 2026-08-07, and on a commercial site it is unreachable: an analytics
// beacon, an ad refresh, a websocket or any poll holds the count above zero
// indefinitely. The page paints in a second or two, the wait runs to the full
// timeout regardless, and Cloudflare then answers `422 / code 6002 Navigation
// timeout` and discards the render — the screenshot is lost even though the
// browser had it long before.
//
// Measured against production before this change, same worker build:
// theverge.com failed on BOTH endpoints at ~18.8s, while example.com (static,
// so genuinely idle) passed. Failure tracked the TARGET, never the endpoint,
// which is why the symptom reads as intermittent rather than broken.
//
// `networkidle2` tolerates up to 2 lingering connections, which is where a page
// with live telemetry actually settles, and it is the standard escape from this
// trap. It still waits for JavaScript, which is the whole point of the Browser
// Run view.
//
// The 18s ceiling stays. It is a real cost, since the free plan allows 10
// MINUTES of browser time per day ACCOUNT-WIDE and roughly 33 timeouts exhaust
// it, but shortening it trades that saving against false failures on genuinely
// slow pages. The budget is better defended by making success the common case
// than by capping the loss on each failure.
const LENS_GOTO = { waitUntil: "networkidle2", timeout: 18000 };

// /lens/shot?url=… → a faithful PNG of the page, rendered by Cloudflare
// Browser Run (real headless Chrome, server-side). The Human view uses this
// only when a site forbids live framing.
// The pipeline reads the cache BEFORE either budget, and the order is the point
// rather than a micro-optimization: every limit here exists to ration Browser
// Run, and a hit spends none of it. Measured 2026-08-15 against a fully warmed
// cache, one visitor clicking through the seeded chips got 429 on the third,
// with all seven entries present in KV the whole time.
//
// 6h, up from 1h. On the free plan a MISS costs a slice of a 6-per-minute,
// 10-minute-a-day allowance, while a stale screenshot costs a slightly old
// picture of a page that mostly did not change. The cache is the real budget
// control here; the rate limits only stop a burst.
const LENS_SHOT = defineLens({
  span: "lens.shot",
  budget: "shot",
  // Either Browser Run door counts. This demanded the BINDING until
  // 2026-10-01, so a deployment holding only a REST token rendered
  // /lens/browser and answered 503 here.
  browser: "render",
  body: "png",
  targets: (params: URLSearchParams) => params.get("url") || "",
  cache: { prefix: "lens:shot:", ttl: 21600 },
  run: async ({ target, env, span: s }) => {
    const payload = {
      url: target,
      viewport: { width: 1280, height: 800, deviceScaleFactor: 1 },
      screenshotOptions: { fullPage: true, type: "png" },
      gotoOptions: LENS_GOTO,
      userAgent: BOT_UA,
    };
    let r;
    try {
      // Through lens-render's seam, so the REST door works here too. CHROMIUM
      // on purpose: this is the faithful picture of the page for the Human
      // view, and Kitesurf was measured drawing /garage with a fallback font and
      // no SVG icons (2026-09-28). The Browser view is where Kitesurf belongs.
      const ran = await span("lens.shot.quick_action", () => runBrowserAction("screenshot", payload, env, { engine: "chromium" }));
      if (!ran) return { ok: false, status: 503, outcome: "no_engine", payload: { ok: false, error: "Browser Run is not configured on this deployment." } };
      r = ran.response;
      s.setAttribute("lens.render_engine", ran.engine);
    } catch (e) {
      // the binding threw rather than answering: a 502 to the visitor, and the
      // reason recorded on the span rather than only inside this string.
      s.setAttribute("lens.error", lensErrorText(e));
      return { ok: false, status: 502, outcome: "binding_threw", payload: { ok: false, error: "Browser Run request failed: " + lensErrorText(e) } };
    }
    const ctype = r.headers.get("content-type") || "";
    // Browser Run refusing us is NOT the target site failing, and the old code
    // reported both as a 502. On the free plan that is the single most likely
    // response here — one Quick Action per 10 seconds account-wide — so the
    // common case was being dressed up as an upstream fault, pointing whoever
    // debugged it at the scanned site instead of at our own budget.
    if (r.status === 429) {
      return {
        ok: false,
        status: 429,
        outcome: "browser_budget_spent",
        payload: {
          ok: false,
          error: `Browser Run is rate-limited right now (free plan: ${BROWSER_FREE_PLAN.perMinute}/min account-wide, ${BROWSER_FREE_PLAN.perDayMinutes} min/day). The live frame and every machine lens still work.`,
        },
      };
    }
    if (!r.ok || !ctype.startsWith("image/")) {
      let detail = "";
      try {
        detail = (await r.text()).slice(0, 300);
      } catch (_e) {
        // An unreadable error body leaves detail empty; the status still goes in the report.
      }
      s.setAttribute("http.response.status_code", r.status);
      return { ok: false, status: 502, outcome: "not_an_image", payload: { ok: false, error: "Browser Run returned " + r.status + ".", detail } };
    }
    const buf = await r.arrayBuffer();
    s.setAttribute("lens.png_bytes", buf.byteLength);
    return { ok: true, value: buf };
  },
});

export function handleLensShot(request, env, ctx, url = new URL(request.url)) {
  return LENS_SHOT.handle(request, env, ctx, url);
}

// Base64 chars, so roughly 4.5 MB of PNG. Chosen to keep the whole snapshot an
// order of magnitude clear of both the KV value cap and the isolate's memory,
// and because an image past this size is not being LOOKED at — it is a 40,000px
// strip of an infinite-scroll page that no pane can usefully render.
const LENS_BROWSER_SHOT_MAX = 6_000_000;

// The "before" side of an interaction delta, read out of the plain snapshot the
// Browser pane's auto-run already cached. Deliberately a READ and never a
// render: manufacturing a before would cost a second Quick Action for one
// click, on an account with ten browser-minutes a day. No plain entry means no
// delta is claimed, which is the honest answer rather than a guessed one.
async function plainTally(env, plainKey) {
  if (!env.RN_KV) return null;
  try {
    const hit = await env.RN_KV.get(plainKey, "json");
    return hit && hit.ok && hit.tally ? hit.tally : null;
  } catch (_e) {
    return null;
  }
}

// Both sides of the comparison run through the SAME documentTally(), which is
// the only reason the number is claimable. An in-page innerText count and
// stripped() are different counters, and comparing two incompatible counters is
// the bug deltaStrip already carries a bail for.
function buildInteraction(recipe, receipt, before) {
  const base = { id: recipe.id, label: recipe.label, claim: recipe.claim, before, beforeSource: before ? "kv" : "none" };
  // No receipt at all: the script never ran. Common and expected — a page
  // serving `script-src 'self'` refuses an inline injection and Quick Actions
  // expose no bypass. The client says so using the CSP it already scanned.
  if (!receipt) return { ...base, ran: false, acted: 0, scanned: 0, note: "no-receipt", outcome: "no-receipt" };
  if (receipt.note === "forged-receipt") return { ...base, ...receipt, outcome: "forged-receipt" };
  const outcome = receipt.note === "threw" ? "threw" : receipt.note === "none-found" ? "nothing-found" : receipt.note === "acted" ? "ran" : receipt.note;
  return { ...base, ...receipt, outcome };
}

// `outcome` exists for the span, where it has to stay separable from
// `lens.outcome` ("the render failed") so that "the render succeeded and the
// recipe found nothing" is still a group-by rather than a filter. The response
// carries `note` and does not need a second spelling of it.
function interactionPayload({ outcome: _outcome, ...rest }) {
  return rest;
}

// /lens/browser?url=… → opt-in rendered evidence for the third Lens pane.
// This deliberately stays separate from /lens/fetch: the normal scan is an
// identified HTTP observation, while this path executes page JavaScript in a
// Browser Run instance and returns a rendered snapshot plus browser structure.
const LENS_BROWSER = defineLens({
  span: "lens.browser",
  budget: "browser",
  browser: "render",
  targets: (params: URLSearchParams) => params.get("url") || "",
  // An unknown id is a 400 and not a silent fall-through to the plain render.
  // Falling through would hand back a perfectly good snapshot that the caller
  // believes is post-interaction, which is the one failure mode this whole
  // feature exists to avoid. Absent `do` is the plain path byte for byte.
  args: (params) => {
    const id = params.get("do");
    if (id == null) return { recipe: null };
    const recipe = lensRecipe(id);
    return recipe ? { recipe } : new LensArgsRefusal("Unknown interaction recipe.", { recipes: lensRecipeIds() });
  },
  // The plain key keeps its exact legacy shape and a recipe run APPENDS to it.
  // Hashing url+id together would have been tidier and would also have changed
  // every plain key in one deploy, invalidating the namespace and buying a wave
  // of fresh Quick Actions against a 10 min/day budget. An allowlisted [a-z] id
  // on the end is safe, cheap, and greppable in KV.
  //
  // 6h, up from 15 MINUTES, which was the shortest TTL of the three browser
  // caches while guarding by far the most expensive call. A render costs a
  // slice of a 10-minute-a-day account-wide allowance and takes ~19s; expiring
  // it after a quarter of an hour meant two visitors twenty minutes apart paid
  // twice for the same page.
  cache: { prefix: "lens:browser:", ttl: 21600, suffix: (args) => args.recipe?.id },
  // Same reasoning as lens.shot, one step heavier: this asks Browser Run for four
  // formats at once (content, screenshot, markdown, accessibility tree) and has
  // FOUR distinct 502 shapes below — binding threw, non-ok status, invalid JSON,
  // and a body that parsed but carried nothing. They are indistinguishable in the
  // client's error string and separable on the span.
  run: async ({ target, args, env, span: s }) => {
    const { recipe } = args;
    const started = Date.now();
    // Fresh per request. The page is being rendered right now and must not be
    // able to guess this; it does not have to survive the request.
    const nonce = recipe ? lensRecipeNonce() : "";
    const payload: Record<string, any> = {
      url: target,
      formats: ["content", "screenshot", "markdown", "accessibilityTree"],
      viewport: { width: 1280, height: 800, deviceScaleFactor: 1 },
      screenshotOptions: { fullPage: true, type: "png" },
      // Same object REFERENCE, not a clone: a contract test asserts this route and
      // /lens/shot share one config by identity, and a per-recipe clone would
      // break it. Both shipping recipes are synchronous, so nothing here needs a
      // settle; an async recipe would ride `waitForTimeout` (a sibling key) rather
      // than reach in here.
      gotoOptions: LENS_GOTO,
      userAgent: BOT_UA,
    };
    // The ONLY place caller input reaches the payload is `url`. `content` is
    // assembled from the frozen registry plus a server-generated nonce, and a
    // contract test asserts no caller bytes appear anywhere else.
    if (recipe) payload.addScriptTag = [{ content: lensRecipeScript(recipe, nonce) }];
    if (recipe) s.setAttribute("lens.recipe", recipe.id);

    let response;
    let engine = "chromium-binding";
    try {
      // Routed through the engine seam, which asks the binding for Kitesurf and
      // falls back to Chromium on a refused option. Still returns a Response,
      // because the four distinct 502 shapes below are the point and must not be
      // flattened into one.
      const run = await span("lens.browser.quick_action", () => runBrowserAction("snapshot", payload, env));
      if (!run) return { ok: false, status: 503, outcome: "no_engine", payload: { ok: false, error: "Browser Run is not configured on this deployment." } };
      response = run.response;
      engine = run.engine;
      s.setAttribute("lens.render_engine", engine);
    } catch (e) {
      s.setAttribute("lens.error", lensErrorText(e));
      return { ok: false, status: 502, outcome: "binding_threw", payload: { ok: false, error: "Browser Run request failed: " + lensErrorText(e) } };
    }
    // Browser Run refusing US is not the scanned site failing. /lens/shot learned
    // this and /lens/browser did not, which is how production answered a 502
    // carrying {"code":2001,"message":"Rate limit exceeded"} on 2026-08-06 — a
    // bad-gateway status pointing whoever read it at react.dev instead of at our
    // own six-per-minute allowance. On the free plan this is the MOST likely
    // response here, so it is the one that most needs to be itself.
    if (response.status === 429) {
      return {
        ok: false,
        status: 429,
        outcome: "browser_budget_spent",
        payload: {
          ok: false,
          reason: "budget_spent",
          error: `Browser Run is rate-limited right now (free plan: ${BROWSER_FREE_PLAN.perMinute}/min account-wide, ${BROWSER_FREE_PLAN.perDayMinutes} min/day). Every other lens still works.`,
        },
      };
    }
    if (!response.ok) {
      let detail = "";
      try {
        detail = (await response.text()).slice(0, 500);
      } catch (_e) {
        // An unreadable error body leaves detail empty; the status still goes in the report.
      }
      s.setAttribute("http.response.status_code", response.status);
      return { ok: false, status: 502, outcome: "upstream_not_ok", payload: { ok: false, error: "Browser Run returned " + response.status + ".", detail } };
    }

    let envelope;
    try {
      envelope = await response.json();
    } catch (e) {
      s.setAttribute("lens.error", lensErrorText(e));
      return { ok: false, status: 502, outcome: "invalid_json", payload: { ok: false, error: "Browser Run returned invalid JSON: " + lensErrorText(e) } };
    }
    const result = envelope && envelope.result ? envelope.result : envelope || {};
    const meta = envelope && envelope.meta ? envelope.meta : {};
    // Strip the receipt FIRST. Everything downstream — documentTally, the 120KB
    // cap, the body the reader sees — has to run on a document that no longer
    // carries our own injected node. Count before stripping and `shape` counts our
    // script; cap before stripping and the receipt falls off the end of a large
    // page and the run reports as "never happened".
    const settled = recipe ? lensRecipeReceipt(String(result.content || ""), nonce) : { receipt: null, html: String(result.content || "") };
    const rawContent = settled.html;
    // The "before" is read out of the PLAIN snapshot's cache entry, whose key is
    // this lens's own prefix over the bare URL.
    const interaction = recipe ? buildInteraction(recipe, settled.receipt, await plainTally(env, "lens:browser:" + (await lensSha256Hex(target)))) : null;
    if (recipe) s.setAttribute("lens.recipe_outcome", interaction.outcome);
    // Every other field on this snapshot is capped; the screenshot was not, and a
    // fullPage PNG has no natural ceiling. Measured 2026-08-04 against production:
    // en.wikipedia.org/wiki/World_War_II returned 24.3 MB of base64 in one
    // response, inside a 128 MB isolate that then stringifies the payload twice
    // (once for the KV write, once for the body) and against a KV value cap of
    // 25 MB. Nothing here fails cleanly at that size: the isolate dies on limits
    // and the client receives Cloudflare's HTML error page instead of JSON.
    const rawShot = String(result.screenshot || "");
    const shotTooBig = rawShot.length > LENS_BROWSER_SHOT_MAX;
    const output: Record<string, any> = {
      ok: true,
      url: target,
      finalUrl: meta.url || target,
      status: meta.status == null ? null : meta.status,
      title: meta.title || "",
      content: rawContent.slice(0, 120000),
      contentTruncated: rawContent.length > 120000,
      markdown: String(result.markdown || "").slice(0, 60000),
      accessibilityTree: result.accessibilityTree || null,
      screenshot: rawShot && !shotTooBig ? "data:image/png;base64," + rawShot : null,
      // Dropping the image silently would read as "the browser took no shot",
      // which is a different observation. Say which one happened.
      screenshotDropped: shotTooBig ? Math.round(rawShot.length * 0.75) : 0,
      // Runtime WebMCP listing needs Browser Run's Chrome-beta lab pool, which
      // the Workers binding cannot reach (the owner's probe for it,
      // lens-webmcp.ts, was deleted after e7b9e2fb). This field keeps that boundary explicit.
      webmcp: {
        status: "lab-required",
        detail: "Listing runtime WebMCP tools needs Browser Run's Chrome-beta lab, which this snapshot cannot reach, so none were looked for.",
      },
      fetchedBy: "Cloudflare Browser Run",
      // WHICH engine rendered this. A reader comparing two snapshots needs to know
      // whether they came from the same one, and "Browser Run" alone stopped being
      // a specific enough answer the moment Kitesurf existed.
      engine,
      // Counted from the FULL body, before the 120KB content cap above, so a
      // truncated `content` field cannot quietly shrink the comparison. The
      // client's deltaStrip subtracts this from the HTTP anatomy.
      tally: documentTally(rawContent),
      tallyTruncated: rawContent.length > 120000,
    };
    // Absent entirely on a plain run, so every existing consumer sees the exact
    // response it saw before. `shape` above stays the AFTER; the before lives
    // inside here, next to the count of what the recipe actually touched. Set
    // before `elapsedMs` so the key order of the JSON is what it always was.
    if (interaction) output.interaction = interactionPayload(interaction);
    output.elapsedMs = Date.now() - started;
    s.setAttribute("lens.content_bytes", rawContent.length);
    s.setAttribute("lens.has_screenshot", !!output.screenshot);
    if (shotTooBig) s.setAttribute("lens.shot_dropped_bytes", output.screenshotDropped);
    s.setAttribute("lens.has_a11y_tree", !!result.accessibilityTree);
    return { ok: true, value: output };
  },
});

export async function handleLensBrowser(request, env, ctx, url = new URL(request.url)) {
  // The published allowlist, answered without a url and without a render, so
  // anyone can read exactly what this route is willing to run before they let
  // it run anything. Same route rather than a new one: run_worker_first is
  // capped at 100 rules and a query parameter costs none of them.
  if (url.searchParams.has("recipes")) {
    return jsonResponse({ ok: true, recipes: lensRecipeCatalog() });
  }
  return LENS_BROWSER.handle(request, env, ctx, url);
}

// X-Frame-Options / CSP frame-ancestors → can a browser embed this live?
function lensFramable(headers) {
  const xfo = (headers["x-frame-options"] || "").toLowerCase();
  if (xfo.includes("deny") || xfo.includes("sameorigin") || xfo.includes("allow-from")) {
    return { framable: false, reason: "X-Frame-Options: " + xfo.trim() };
  }
  const csp = headers["content-security-policy"] || "";
  const m = csp.match(/frame-ancestors([^;]*)/i);
  if (m) {
    const val = m[1].toLowerCase();
    if (/'none'/.test(val)) return { framable: false, reason: "CSP frame-ancestors 'none'" };
    if (!/\*/.test(val)) return { framable: false, reason: "CSP frame-ancestors restricts embedding" };
  }
  return { framable: true, reason: null };
}

// The target allowlist lives in lib/public-fetch.ts, beside the host floor it
// wraps, so `lens-reader/` (a separate Worker) shares the same guard. Re-exported
// here because every existing caller and contract test names it on this module.
export { validateLensTarget };

function lensDoorCount(agent) {
  return ["mcp", "nlweb", "webmcp", "agentCard", "openapi", "apiCatalog"]
    .map((key) => agent?.[key])
    .filter((door) => door && (door.verdict === "yes" || door.verdict === "likely" || door.verdict === "maybe" || door.present || door.found)).length;
}

// Compact, stable Lens output for comparison and machine callers. Full scans
// remain available from /lens/fetch; these helpers deliberately exclude raw
// HTML, headers, and third-party response bodies.
export function lensObservationSummary(result) {
  const readiness = result?.readiness || {};
  const terms = result?.terms || {};
  const spectrum = terms.spectrum || {};
  const anatomy = result?.anatomy || {};
  const structured = result?.structured || {};
  const title = structured.title || result?.title || "";
  const phases = result?.phases || { page: true, discovery: true, botViews: true };
  // A side whose discovery did not run has no score, no doors and no surfaces.
  // They are NULL rather than 0 and false, because "0 agent doors" and "no
  // machine surfaces published" are claims about the site, and nobody looked.
  // lens_page promised this in its description and the summary emitted zeros.
  const measured = phases.discovery !== false;
  const summary = {
    url: result?.url || "",
    finalUrl: result?.finalUrl || result?.url || "",
    redirected: !!result?.redirected,
    status: result?.status ?? null,
    contentType: result?.contentType || "",
    elapsedMs: result?.elapsedMs ?? null,
    truncated: !!result?.truncated,
    title: String(title).slice(0, 240),
    wordCount: anatomy.wordCount ?? 0,
    bytes: anatomy.rawBytes ?? null,
    // A prefix parse must be visible. Silently reporting a 2MB page's first
    // 256KB as its word count and its cost is the same class of error as
    // calling an unreachable door a shut one.
    parsedBytes: anatomy.parsedBytes ?? anatomy.rawBytes ?? null,
    parseTruncated: !!anatomy.parseTruncated,
    readiness: readiness.overall ?? null,
    fieldScore: readiness.field?.overall ?? null,
    level: readiness.level ?? null,
    levelName: readiness.levelName ?? null,
    levelNote: readiness.levelNote ?? null,
    tier: spectrum.tier || "unknown",
    doors: lensDoorCount(result?.agent),
    // The dollar figure the verdict strip states for a single scan, carried
    // into the summary so a head-to-head can price both sides. Additive to the
    // /lens/compare + MCP contract; null for non-HTML bodies, never faked.
    cost: (() => {
      const base = result?.cost?.tiers?.[0];
      const rate = result?.cost?.rates?.[0];
      if (!base || !rate) return null;
      return { tokens: base.tokens, usdPerRead: +((base.tokens / 1e6) * rate.usdPerMtok).toFixed(4), model: rate.model };
    })(),
    // Carried so a caller can tell a zero from an absence. Without it a
    // page-only scan reports `doors: 0` and `readiness: null`, which reads as a
    // verdict rather than as "that phase did not run".
    phases,
    surfaces: {
      llms: !!result?.discovery?.llmsTxt?.ok,
      markdown: !!result?.agent?.mdNegotiation?.supported,
      mcp: !!(result?.agent?.mcp && ["yes", "likely"].includes(result.agent.mcp.verdict)),
      agentCard: !!(result?.agent?.agentCard?.present || result?.agent?.agentCard?.found),
      apiCatalog: !!(result?.agent?.apiCatalog?.present || result?.agent?.apiCatalog?.found),
    },
  };
  if (measured) return summary;
  // On an unmeasured side the level's NAME carries the reason. It is the one
  // free-text field both compare renderers already print beside the score (the
  // SSR fragment here and the hashed lens.js client), so the reason reaches a
  // reader without re-minting a content-hashed asset.
  return {
    ...summary,
    readiness: null,
    fieldScore: null,
    level: null,
    tier: null,
    doors: null,
    surfaces: null,
    levelName: phases.discoveryDeferred ? "discovery deferred" : "discovery not run",
    levelNote: phases.discoveryDeferred ? LENS_DEFERRED_NOTE : null,
  };
}

const LENS_DEFERRED_NOTE =
  "This side's origin discovery was deferred so the comparison stays inside the 50 subrequests one Workers Free invocation allows. Compare again and it runs live or comes from cache.";

// The fields a side only has once its discovery ran. Comparing them across a
// side that never measured them would report "doors 3 -> null" as a change.
const LENS_DISCOVERY_FIELDS = new Set(["readiness", "level", "tier", "doors"]);

function compareLensObservations(left, right) {
  const bothMeasured = left?.phases?.discovery !== false && right?.phases?.discovery !== false;
  const fields = [
    ["status", "status"],
    ["finalUrl", "final URL"],
    ["contentType", "content type"],
    ["title", "title"],
    ["wordCount", "word count"],
    ["bytes", "bytes"],
    ["readiness", "readiness"],
    ["level", "readiness level"],
    ["tier", "spectrum tier"],
    ["doors", "agent doors"],
  ].filter(([key]) => bothMeasured || !LENS_DISCOVERY_FIELDS.has(key));
  const changes = fields
    .filter(([key]) => left?.[key] !== right?.[key])
    .map(([key, label]) => ({
      field: key,
      label,
      before: left?.[key] ?? null,
      after: right?.[key] ?? null,
    }));
  if (!bothMeasured) return changes;
  for (const key of ["llms", "markdown", "mcp", "agentCard", "apiCatalog"]) {
    if (left?.surfaces?.[key] !== right?.surfaces?.[key])
      changes.push({
        field: `surfaces.${key}`,
        label: `surface: ${key}`,
        before: !!left?.surfaces?.[key],
        after: !!right?.surfaces?.[key],
      });
  }
  return changes;
}

// How each side's discovery was obtained, named for a reader of the payload.
function lensDiscoverySource(phases) {
  if (!phases || phases.discovery === false) return phases?.discoveryDeferred ? "deferred" : "none";
  if (phases.discoveryCached) return "cached";
  if (phases.discoveryShared) return "shared";
  return phases.subrequestCap ? "refused" : "live";
}

// A cold compare used to run two live discoveries in one invocation: 72
// subrequests against Workers Free's 50, with the loser's probes refused and
// read as absent. The board (see discoveryBoard) lets at most one side run live;
// a cold pair now costs 41, and a repeat compare hands the live run to the side
// that is still cold, so the second compare of a pair is complete.
export async function compareLensTargets(leftUrl, rightUrl, env, opts: { skipBotViews?: boolean; signal?: AbortSignal } = {}) {
  const board = discoveryBoard(["left", "right"]);
  const inspect = (url, side) =>
    lensInspect(url, env, { skipBotViews: opts.skipBotViews !== false, board, side, signal: opts.signal })
      // A side that ends before discovery (a fetch error, a non-HTML body, a
      // blocked host) never reports on its own, and the other side would wait on
      // it forever. Passing on settle releases the board on every exit path.
      .finally(() => board.pass(side));
  const [left, right] = await Promise.all([inspect(leftUrl, "left"), inspect(rightUrl, "right")]);
  const leftSummary = lensObservationSummary(left);
  const rightSummary = lensObservationSummary(right);
  return {
    left: leftSummary,
    right: rightSummary,
    changes: compareLensObservations(leftSummary, rightSummary),
    discovery: { left: lensDiscoverySource(leftSummary.phases), right: lensDiscoverySource(rightSummary.phases) },
  };
}

// One spec for every compare caller: the JSON route below, the SSR'd
// ?url=A&vs=B branch of handleLens, and /mcp's lens_compare. Splitting these
// would eventually split the budget, which is the mistake LENS_BUDGETS exists
// to prevent. A bad target answers with its label, left before right.
export const LENS_COMPARE = defineLens({
  budget: "compare",
  targets: (input: { left?: string | null; right?: string | null; signal?: AbortSignal }) => ({ left: input.left || "", right: input.right || "" }),
  args: (input) => (input.signal ? { signal: input.signal } : {}),
  run: async ({ target, args, env, request }) => ({
    ok: true,
    value: await compareLensTargets(target.left, target.right, env, { signal: args.signal ?? request?.signal }),
  }),
  onThrow: (e) => ({ status: 502, payload: { ok: false, error: "Lens comparison failed.", detail: lensErrorText(e).slice(0, 240) } }),
});

async function compareLensRequest(request, env, ctx, leftRaw, rightRaw, signal?: AbortSignal) {
  const o = await LENS_COMPARE.run({ left: leftRaw, right: rightRaw, signal }, request, env, ctx);
  return o.kind === "ok"
    ? { status: 200, payload: { ok: true, comparedAt: new Date().toISOString(), ...o.value }, headers: policyHeaders(o.budgets) }
    : lensStatusPayload(o);
}

export async function handleLensCompare(request, env, ctx, url = new URL(request.url)) {
  const result = await compareLensRequest(request, env, ctx, url.searchParams.get("left"), url.searchParams.get("right"));
  return jsonResponse(result.payload, result.status, result.headers ?? {});
}

// the orchestrator: fetch the target, parse it, then probe the origin's
// site-level files in parallel. returns the full lens envelope.
// TRACING NOTE, because the numbers here disagree on purpose. `out.elapsedMs`
// below is computed the moment the main fetch and body read finish, and it is a
// PUBLIC field of /lens/fetch's JSON, so it keeps meaning exactly that. It has
// never covered the discovery fan-out further down: 28 parallel probes, one of
// which (`botViews`) is itself 10 fetches. So on an HTML target, `elapsedMs`
// routinely describes a fraction of the work the scan actually did, and nothing
// measured the rest.
//
// The `lens.*` spans are that missing measurement. `lens.inspect` is the honest
// total; `lens.inspect.fetch` is what elapsedMs reports; `lens.discovery` is the
// part that was invisible. Every probe inside it is an auto-instrumented child
// fetch named by URL, so a straggler identifies itself without any per-probe
// code here.
export async function lensInspect(targetUrl, env, opts) {
  // Workflow census steps enter here without the HTTP dispatcher. Share the
  // policy read across this scan too, keeping its fan-out inside the budget.
  if (!env?.BOT_ROBOTS_CACHE) env = withBotPolicyCache(env || {});
  opts = opts || {};
  return span("lens.inspect", (s) => lensInspectInner(targetUrl, env, opts, s), {
    "lens.target_host": safeHost(targetUrl),
    "lens.skip_bot_views": opts.skipBotViews === true ? true : undefined,
  });
}

async function lensInspectInner(targetUrl, env, opts, sInspect) {
  const started = Date.now();
  const parentSignal: AbortSignal | undefined = opts.signal;
  const deadline = probeSignal(LENS_FETCH_TIMEOUT_MS, parentSignal);
  let res,
    body = "",
    truncated = false,
    ct = "",
    isTextual = false,
    isHtml = false,
    undecodable = "";
  ({ res, body, truncated, ct, isTextual, isHtml, undecodable } = await span("lens.inspect.fetch", async (s) => {
    const r0 = await lensFetch(targetUrl, env, deadline);
    const ct0 = r0.headers.get("content-type") || "";
    // A SURVIVING content-encoding means nobody decoded this body, and we cannot.
    // The runtime decodes what it fetches over the wire and strips the header on
    // the way in, so for an external target this is always absent — which is why
    // it is a reliable tripwire rather than a routine case. What it catches is an
    // in-process response (SELF_FETCH) that came back still compressed: the
    // runtime has no brotli decoder, so reading those bytes as UTF-8 yields
    // mojibake that renders as a real page full of garbage.
    //
    // dispatch.ts's IDENTITY_BODY is the actual fix and this should never fire. It
    // is here because the failure it guards is SILENT — the bug it was written
    // for shipped mojibake on this site's own front page while every third-party
    // URL looked perfect. Refusing to parse says so; decoding anyway does not.
    const enc0 = (r0.headers.get("content-encoding") || "").trim().toLowerCase();
    const undecodable0 = enc0 && enc0 !== "identity" ? enc0 : "";
    const ct0Textual = ct0 === "" || /text|html|xml|json|javascript|\+xml|\+json/i.test(ct0);
    const isTextual0 = ct0Textual && !undecodable0;
    const isHtml0 = /html/i.test(ct0) && !undecodable0;
    let body0 = "",
      truncated0 = false;
    // read the body inside the same deadline. Clearing a timer before the read
    // (as this once did) left a slow-drip response unbounded in wall time, and
    // AbortSignal.timeout covers headers and body by construction.
    if (isTextual0) {
      const r = await lensReadCapped(r0, 2 * 1024 * 1024);
      body0 = r.text;
      truncated0 = r.truncated;
    } else if (undecodable0) {
      try {
        await r0.body?.cancel();
      } catch (_e) {
        // Cancel only frees a body nobody reads; one already closed has nothing to free.
      }
    }
    if (undecodable0) s.setAttribute("lens.undecodable_encoding", undecodable0);
    s.setAttribute("http.response.status_code", r0.status);
    s.setAttribute("lens.content_type", ct0 || undefined);
    s.setAttribute("lens.body_bytes", body0.length);
    s.setAttribute("lens.body_truncated", truncated0);
    s.setAttribute("lens.redirected", (r0.url || targetUrl) !== targetUrl);
    return { res: r0, body: body0, truncated: truncated0, ct: ct0, isTextual: isTextual0, isHtml: isHtml0, undecodable: undecodable0 };
  }));
  sInspect.setAttribute("http.response.status_code", res.status);
  sInspect.setAttribute("lens.is_html", isHtml);

  const finalUrl = res.url || targetUrl;
  const headers: Record<string, string> = {};
  for (const [k, val] of res.headers) headers[k] = val;

  // ASSEMBLED IN STAGES, which is why the type is open rather than the literal
  // tsc would infer. What follows attaches a dozen optional tiers as each one
  // succeeds or is skipped (bodyUnreadable, framable, anatomy, structured, ai,
  // cost, phases, discovery, wire, agent, botViews, readiness, terms, spectrum),
  // and every one of them is legitimately absent on some target. Declaring the
  // closed literal would mean listing fourteen optional members whose real
  // shapes live in the functions that produce them, which is a second copy that
  // rots; the alternative here is one honest boundary at the accumulator.
  const out: Record<string, any> = {
    ok: true,
    url: targetUrl,
    finalUrl,
    redirected: finalUrl !== targetUrl,
    status: res.status,
    contentType: ct,
    binary: !isTextual,
    truncated,
    elapsedMs: Date.now() - started,
    fetchedBy: BOT_UA,
    headers,
  };
  // Name the refusal in the payload, not just in a span. A consumer that sees an
  // empty anatomy deserves the reason, and "the body arrived br-encoded and this
  // runtime cannot decode br" is a fact about the exchange worth reporting.
  if (undecodable) out.bodyUnreadable = { reason: "undecodable-content-encoding", encoding: undecodable };

  // can the browser embed this URL live in an <iframe>, or does the site
  // forbid framing (so the Human view must fall back to a screenshot)?
  var fr = lensFramable(headers);
  out.framable = fr.framable;
  out.frameReason = fr.reason;

  // The parse phase is the one part of a scan that is pure compute: an
  // HTMLRewriter pass over up to 2MB, a full-text extraction, a markdown
  // conversion, and a regex title grab.
  //
  // THIS SPAN READS 0ms AND THAT IS NOT A BUG — do not go looking for the
  // missing time. Measured in production 2026-07-29 against a 752KB Wikipedia
  // page (81KB of markdown out): `lens.inspect` 685ms decomposed as
  // `lens.discovery` 656 + `lens.inspect.fetch` 29 + this span 0. Workers spans
  // inherit the frozen-clock semantics of `Date.now()`: the clock advances across
  // I/O, not during synchronous execution. So a span cannot measure CPU, and the
  // hope that it would was wrong. The span is kept for its `lens.body_bytes` /
  // `lens.word_count` / `lens.markdown_bytes` attributes, which do say how much
  // work this phase was handed. For actual CPU, read `cpuTime` off the tail event.
  if (isHtml && body) {
    await span("lens.inspect.parse", async (s) => {
      s.setAttribute("lens.body_bytes", body.length);
      // ── the parse budget ─────────────────────────────────────────────────
      // This is the one genuinely CPU-BOUND thing lens does, and it was bounded
      // only by the 2MB fetch cap. lensText and lensMarkdown are regex chains —
      // roughly thirty sequential global replaces, each allocating a new string —
      // so cost is linear in bytes handed to them.
      //
      // MEASURED (node, same V8, synthetic HTML): ~32ms per MB.
      //    64 KB → 3.2ms    256 KB →  8.0ms    752 KB → 24.2ms    2 MB → 64.2ms
      // Serialization of the result is noise beside it (0.1–1.1ms).
      //
      // 2MB of parse cannot fit anywhere near the Workers FREE ceiling of 10ms
      // CPU per invocation, and even on Paid it is 64ms spent on a page nobody
      // reads past the first screen of. Capping the PARSE (not the fetch) bounds
      // the worst case without changing the common one: the median page is far
      // under this and is unaffected.
      // Overridable per deployment through lensParseCap, so moving lens onto the
      // free plan is a var flip: set LENS_PARSE_KB: bindings.text("64") in
      // cloudflare.config.ts.
      //
      // THE DEFAULT ARM HAS TO BE A REAL BRANCH. Written as a `||` fallback
      // (`Math.max(8, Number(env?.LENS_PARSE_KB) || 0) * 1024 || LENS_PARSE_CAP`),
      // the unset var gives 8192, which is truthy, so the floor meant for a
      // misconfigured override became the cap for everybody. It read as a text
      // bug: 8 KB rarely reaches <body> and cuts mid-<style>, so the reader showed
      // CSS and feature-flag JSON as the page's "text". Measured against production
      // 2026-08-09: every target reported parsedBytes 8192, including a 1.3 MB
      // cloudflare.com and a 572 KB github.com.
      const cap = lensParseCap(env);
      const parseable = body.length > cap ? body.slice(0, cap) : body;
      const parseTruncated = parseable.length < body.length;
      s.setAttribute("lens.parsed_bytes", parseable.length);
      s.setAttribute("lens.parse_truncated", parseTruncated);

      const { anatomy, structured, markdown, textLength } = await analyzeLensDocument(parseable, finalUrl, body.length);
      out.anatomy = anatomy;
      out.structured = structured;
      out.ai = { markdown };
      // context economics: the same page, priced per representation an agent
      // could ingest. Full (unsliced) lengths — the slices above are UI caps.
      // Priced on what was actually parsed, and flagged when that is a prefix.
      // Extrapolating to the full byte count would be inventing a number: token
      // density is not uniform across a document, and the tail of a big page is
      // usually markup rather than prose.
      out.cost = lensCost({ html: parseable.length, text: textLength, markdown: markdown.length, headings: out.anatomy.headings });
      if (parseTruncated) out.cost.partial = { parsedBytes: parseable.length, rawBytes: body.length };
      s.setAttribute("lens.word_count", out.anatomy.wordCount);
      s.setAttribute("lens.markdown_bytes", out.ai.markdown.length);
    });
  } else if (isTextual && body) {
    out.anatomy = { ...lensTextPreview(body, lensText(body)), rawBytes: body.length, headings: [], imgTotal: 0, imgNoAlt: 0 };
    out.cost = lensCost({ raw: body.length });
  }

  // ── the probe/derive seam ─────────────────────────────────────────────
  // Everything above this line DERIVES from bytes already in hand: anatomy,
  // structured data, markdown, token cost. Zero further network. Everything
  // below needs the fan-out.
  //
  // A caller that only wants the derived half can stop here and pay one
  // subrequest instead of twenty-eight, which is what lets a UI paint readiness
  // immediately and fill the rest in behind it.
  //
  // The fields below are then ABSENT rather than empty. That distinction is the
  // whole reason this is a phase flag and not a filter: a readiness score
  // computed without discovery is not a partial score, it is a WRONG one, and
  // `doors: 0` would read as "this site has no agent doors" when it means
  // "nobody looked". Same rule as lib/doors.ts's shut-versus-unread.
  out.phases = { page: true, discovery: false, botViews: false };
  if (opts.phases && !opts.phases.includes("discovery")) return out;
  if (parentSignal?.aborted) return out;

  // site-level discovery — probe the origin's well-known files + agent doors
  // in parallel.
  // re-validate the FINAL url before probing its origin: the input allowlist only
  // vetted the url the user typed, but redirect:"follow" could have landed us on a
  // private/link-local host. a blocked final host skips discovery entirely.
  const origin = (() => {
    try {
      const u = new URL(finalUrl);
      return privateHostBlocked(u.hostname.toLowerCase()) ? null : u.origin;
    } catch {
      return null;
    }
  })();
  if (origin) {
    // Scanning our OWN /lens route is a fan-out trap. SELF_FETCH dispatches each probe
    // back through route() into handleLens, and every one of those re-runs a COMPLETE
    // inspection of the inner ?url= target: the main fetch, plus markdown negotiation,
    // plus ten bot identities = 12 full nested scans inside one invocation. SELF_FETCH
    // nulls itself one level down, so DEPTH was already bounded; this bounds the WIDTH.
    // Neither probe says anything meaningful about the lens itself anyway.
    const selfLens = (() => {
      try {
        const u = new URL(finalUrl);
        return u.hostname.toLowerCase() === CANONICAL_HOST && /^\/lens(\/|$)/.test(u.pathname);
      } catch {
        return false;
      }
    })();
    // THE fan-out: 28 concurrent probes, and `botViews` is 10 fetches on its own,
    // so a full scan of an HTML target makes on the order of 37 outbound requests
    // after the one the visitor asked for. None of it was measured before —
    // `out.elapsedMs` was already fixed above. Each probe shows up as an
    // auto-instrumented child fetch under this span, named by its URL, so "which
    // well-known file is the slow one" answers itself.
    // ── the fan-out, split on the seam that decides its cost ──────────────
    // 26 of these 28 probes depend only on the ORIGIN: robots.txt, llms.txt, the
    // well-known files, the MCP endpoint, DNS-AID. Nothing about them changes
    // with which page you scanned, and they were being re-fetched on every scan
    // anyway — 656ms of a measured 685ms, for answers that were already known.
    //
    // So they move behind an origin-keyed cache (originDiscovery below) and only
    // the genuinely per-URL pair stays live: Markdown negotiation, which is a
    // property of the document rather than the site, and the bot-view sampling,
    // which refetches THIS url as ten identities (eight crawlers, two controls).
    const disco = await originDiscovery(origin, new URL(finalUrl).hostname, env, { selfLens, board: opts.board, side: opts.side, signal: parentSignal });
    // Only a board can defer, and only compareLensTargets passes one. The page
    // phase is complete, so this returns exactly what a page-only scan returns,
    // with the reason on it: discovery was not measured in this invocation.
    if (!disco) {
      out.phases.discoveryDeferred = true;
      return out;
    }
    if (parentSignal?.aborted) return out;
    const {
      robots,
      sitemap,
      sitemapDeclared,
      llms,
      llmsFull,
      aiTxt,
      secTxt,
      tdmrep,
      agentCard,
      openapi,
      aiPlugin,
      apiCatalog,
      mcp,
      nlweb,
      webBotAuth,
      openidConfig,
      oauthServer,
      oauthResource,
      authMd,
      mcpServerCard,
      agentSkills,
      ucp,
      acp,
      ap2,
      agentsMd,
      dnsAid,
      ech,
    } = disco;

    const [mdNego, botViews] = await span("lens.discovery.per_url", (s) => {
      s.setAttribute("lens.origin_host", safeHost(origin));
      s.setAttribute("lens.discovery_cached", !!disco.cached);
      return Promise.all([
        isHtml && !selfLens ? lensProbeMdNego(finalUrl, env, parentSignal) : Promise.resolve(null),
        // bot-view sampling is 10 extra fetches per scan (8 crawlers + 2 controls). The census
        // (opts.skipBotViews) only needs tier/score/doors, so it skips them to
        // stay well under the per-invocation subrequest budget when sweeping the
        // whole roster. Its own span because it is the single heaviest entry
        // here and the only one that gets skipped — a scan missing it should
        // look different.
        selfLens || opts.skipBotViews ? Promise.resolve([]) : span("lens.discovery.bot_views", () => lensProbeBotViews(finalUrl, env, parentSignal)),
      ]);
    });

    // A 2xx that is really a wall: one Clef call over every view the regex left
    // unflagged (lens-walls.ts has the measurement). Skipped once the platform
    // has refused probes, since a refused call would read as unread anyway and
    // the budget is what ran out. Before readiness, so a walled CONTROL stops
    // counting as admitted and the crawler rows read as unmeasured.
    if (Array.isArray(botViews) && botViews.length && !(disco.refused || subrequestLimitIn({ mdNego, botViews }))) {
      const walls = await span("lens.discovery.walls", async (s) => {
        const w = await classifyWalls(botViews, env || {});
        s.setAttribute("lens.walls_asked", w.asked);
        s.setAttribute("lens.walls_distinct", w.distinct);
        s.setAttribute("lens.walls_flagged", w.flagged);
        s.setAttribute("lens.walls_outcome", w.outcome);
        return w;
      });
      out.phases.wallCheck = walls.outcome;
    }

    out.phases.discovery = true;
    out.phases.botViews = Array.isArray(botViews) && botViews.length > 0;
    out.phases.discoveryCached = !!disco.cached;
    if (disco.shared) out.phases.discoveryShared = true;
    // The platform's ceiling refused some of this scan's probes. Each one reads
    // as unknown on its own (never as absent), and this flag says why so a
    // caller can tell "the site did not answer" from "we ran out of budget".
    if (disco.refused || subrequestLimitIn({ mdNego, botViews })) out.phases.subrequestCap = true;

    const feeds = (out.structured?.relLinks || []).filter(
      (l) => /alternate/.test(l.rel) && /(rss|atom|feed|\+xml|\+json)/i.test((l.type || "") + " " + (l.href || "")),
    );
    out.discovery = {
      origin,
      robotsTxt: robots,
      sitemapXml: sitemap,
      sitemapDeclared,
      llmsTxt: llms,
      llmsFullTxt: llmsFull,
      aiTxt,
      securityTxt: secTxt,
      feeds,
      dnsAid,
      agentsMd,
      webBotAuth,
      oauthDiscovery: { openidConfiguration: openidConfig, oauthAuthorizationServer: oauthServer },
      oauthProtectedResource: oauthResource,
      authMd,
      mcpServerCard,
      agentSkills,
      commerce: { ucp, acp, ap2 },
    };
    // The transport-layer counterfactuals: what the wire carries (a shared
    // dictionary, so a repeat fetch is a delta) and what it hides (ECH, so the
    // destination name isn't in the clear). Both read off signals already gathered.
    out.wire = { dictionary: lensDetectDictionary(headers), ech };
    out.ai = out.ai || {};
    out.ai.llmsTxtPresent = llms.ok;
    out.ai.directives = {
      metaRobots: out.structured?.meta?.robots || null,
      xRobotsTag: headers["x-robots-tag"] || null,
      namesAiCrawlers: robots.ok
        ? /GPTBot|ClaudeBot|Claude-Web|Google-Extended|CCBot|PerplexityBot|anthropic-ai|OAI-SearchBot|Bytespider|Amazonbot/i.test(robots.body || "")
        : false,
    };
    out.terms = lensTerms({
      finalUrl,
      status: res.status,
      headers,
      body,
      robots,
      tdmrep,
      metaRobots: out.structured?.meta?.robots || null,
    });
    out.agent = lensAgentDoors({
      llmsTxt: llms,
      mdNego,
      mcp,
      nlweb,
      agentCard,
      openapi,
      aiPlugin,
      apiCatalog,
      webmcp: isHtml ? lensDetectWebmcp(body) : { found: false },
    });
    out.botViews = botViews;
    // Readiness is judged from the probe RESULTS, each of which carries its own
    // status and body, rather than from the page that prompted the fan-out.
    out.readiness = lensReadiness({
      headers,
      robots,
      sitemap,
      sitemapDeclared,
      terms: out.terms,
      discovery: out.discovery,
      agent: out.agent,
      openapi,
      botViews,
      // Always null on the initial scan, and that is the design rather than a
      // gap: this pass is 28 cheap HTTP probes, while execution evidence needs a
      // real browser off a 10-minute-a-day account ceiling. The two checks come
      // back neutral here and are filled in by /lens/wire, which already opens
      // the CDP session they ride.
      execution: null,
    });
    out.readiness.field = lensFieldEvidence({
      status: out.status,
      bodyUnreadable: out.bodyUnreadable,
      anatomy: out.anatomy,
      agent: out.agent,
      botViews,
    });
    // The mirror above weighs every declaration the same. This reweighs the
    // same evidence by what the site actually serves (lens-need.ts), and so
    // reads the mirror and field results rather than re-deriving them.
    out.readiness.need = lensNeed({
      status: out.status,
      bodyUnreadable: out.bodyUnreadable,
      url: out.url,
      finalUrl: out.finalUrl,
      isHtml,
      anatomy: out.anatomy,
      structured: out.structured,
      headers,
      cost: out.cost,
      readiness: out.readiness,
      agent: out.agent,
      terms: out.terms,
      openapi,
      botViews,
    });
  }
  return out;
}

// honest, identified fetch — AadharshBot UA + a required Web Bot Auth
// signature for external targets, the same identity the rest of the site
// crawls under. Self-dispatch stays local and therefore has no wire signature.
// `accept` override: the md-negotiation and MCP probes speak different Accepts.
// `opts.postQuantum: false` drops sig2 on fan-out probes (botauth.ts has the
// measurement); the page being scanned keeps both labels.

export async function originDiscovery(origin, hostname, env, opts?: DiscoveryOpts): Promise<OriginDiscovery>;
export async function originDiscovery(origin, hostname, env, opts: DiscoveryOpts & { board?: DiscoveryBoard; side?: string }): Promise<OriginDiscovery | null>;
export async function originDiscovery(
  origin,
  hostname,
  env,
  opts: DiscoveryOpts & { board?: DiscoveryBoard; side?: string } = {},
): Promise<OriginDiscovery | null> {
  return runOriginDiscovery(origin, hostname, env, discoveryFanOut, opts);
}

async function discoveryFanOut(origin, hostname, env, signal?: AbortSignal): Promise<DiscoveryPayload> {
  return span("lens.discovery", async (s) => {
    s.setAttribute("lens.origin_host", safeHost(origin));
    s.setAttribute("lens.discovery_cached", false);
    const [
      robots,
      sitemap,
      llms,
      llmsFull,
      aiTxt,
      secTxt,
      tdmrep,
      agentCard,
      openapi,
      aiPlugin,
      apiCatalog,
      mcp,
      nlweb,
      webBotAuth,
      openidConfig,
      oauthServer,
      oauthResource,
      authMd,
      mcpServerCard,
      agentSkills,
      ucp,
      acp,
      ap2,
      agentsMd,
      dnsAid,
      ech,
    ] = await Promise.all([
      lensProbe(origin + "/robots.txt", env, undefined, signal),
      lensProbe(origin + "/sitemap.xml", env, undefined, signal),
      lensProbe(origin + "/llms.txt", env, undefined, signal),
      lensProbe(origin + "/llms-full.txt", env, undefined, signal),
      lensProbe(origin + "/ai.txt", env, undefined, signal),
      lensProbe(origin + "/.well-known/security.txt", env, undefined, signal),
      lensProbe(origin + "/.well-known/tdmrep.json", env, undefined, signal),
      lensProbe(origin + "/.well-known/agent-card.json", env, undefined, signal),
      lensProbe(origin + "/openapi.json", env, undefined, signal),
      lensProbe(origin + "/.well-known/ai-plugin.json", env, undefined, signal),
      lensProbe(origin + "/.well-known/api-catalog", env, undefined, signal),
      lensProbeMcp(origin, env, signal),
      lensProbeNlweb(origin, env, signal),
      lensProbe(origin + "/.well-known/http-message-signatures-directory", env, undefined, signal),
      lensProbe(origin + "/.well-known/openid-configuration", env, undefined, signal),
      lensProbe(origin + "/.well-known/oauth-authorization-server", env, undefined, signal),
      lensProbe(origin + "/.well-known/oauth-protected-resource", env, undefined, signal),
      lensProbe(origin + "/auth.md", env, undefined, signal),
      lensProbe(origin + "/.well-known/mcp/server-card.json", env, undefined, signal),
      lensProbe(origin + "/.well-known/agent-skills/index.json", env, undefined, signal),
      lensProbe(origin + "/.well-known/ucp", env, undefined, signal),
      lensProbe(origin + "/.well-known/acp.json", env, undefined, signal),
      lensProbe(origin + "/.well-known/ap2", env, undefined, signal),
      lensProbeAgentsMd(origin, env, signal),
      lensProbeDnsAid(hostname, signal),
      lensProbeEch(hostname, signal),
    ]);
    // ONE conditional follow-up, and only when the convention did not deliver:
    // robots.txt names where the sitemap actually is. Sequential because it
    // cannot be known until robots.txt has been read, and skipped entirely on
    // the common path, so the fan-out above keeps its shape for every site
    // whose sitemap sits where the convention says.
    let sitemapDeclared: any = null;
    if (!lensSitemapVerdict(sitemap).valid) {
      const declared = signal?.aborted ? null : lensSitemapDeclared(robots, origin);
      if (declared) {
        s.setAttribute("lens.sitemap_declared", true);
        const probe: Record<string, any> = await lensProbe(declared, env, undefined, signal);
        // Count first, then TRIM. This whole result is cached as one JSON blob
        // under DISCOVERY_MAX_BYTES, and a large sitemap kept whole would push
        // the blob over that ceiling — which does not error, it just stops
        // caching, so the site silently pays 28 probes on every future scan.
        // The shape check only needs the head of the document.
        if (probe.ok && asText(probe.body) !== null) {
          probe.entries = (probe.body.match(/<url>|<sitemap>/gi) || []).length;
          probe.body = probe.body.slice(0, 8 * 1024);
        }
        sitemapDeclared = probe;
      }
    }
    return {
      robots,
      sitemap,
      sitemapDeclared,
      llms,
      llmsFull,
      aiTxt,
      secTxt,
      tdmrep,
      agentCard,
      openapi,
      aiPlugin,
      apiCatalog,
      mcp,
      nlweb,
      webBotAuth,
      openidConfig,
      oauthServer,
      oauthResource,
      authMd,
      mcpServerCard,
      agentSkills,
      ucp,
      acp,
      ap2,
      agentsMd,
      dnsAid,
      ech,
    };
  });
}

// /ask — NLWeb's REST convention. A real instance answers JSON (usually an
// error asking for a query); we never send one, so nothing runs on their side.
export async function lensProbeNlweb(origin, env, parentSignal?: AbortSignal) {
  if (parentSignal?.aborted) return { verdict: "unknown", detail: "probe failed", error: "aborted" };
  try {
    const deadline = probeSignal(5000, parentSignal);
    const res = await lensFetch(origin + "/ask", env, deadline, "application/json", FAN_OUT);
    const ct = (res.headers.get("content-type") || "").split(";")[0].trim();
    const head = (await lensReadCapped(res, 1024)).text.trim();
    if (res.status === 404 || /html/i.test(ct)) return { verdict: "no", detail: res.status === 404 ? "no /ask" : "HTML at /ask (a page, not an endpoint)" };
    const json = /json/i.test(ct) || head.startsWith("{");
    // A door has to ANSWER before it counts as one. This accepted ANY non-404
    // JSON, and error pages are overwhelmingly JSON on a JSON endpoint, so a
    // `410 Gone`, a `412`, a `429` and a bare `401` all read as "NLWeb-shaped"
    // — and because an NLWeb door is an ACTION surface, each one promoted its
    // whole site to Agent-Native. Measured over a 46-site survey (2026-08-15):
    // 4 of the 6 sites this rubric called Agent-Native earned the top rung from
    // a /ask that answered 410, 412, 429 or 401. One decade-dead API and three
    // bot walls, scored as a working agent interface.
    // SSE is the protocol's DEFAULT framing (streaming defaults to true), so an
    // origin that streams here is answering as an NLWeb server rather than
    // failing. This probe demanded JSON and therefore graded a correctly
    // behaving instance ABSENT — and a bot wall does not stream, so accepting
    // this reopens none of the false positives the tightening below closed.
    const streamed = /^text\/event-stream$/i.test(ct) || /^[^\S\n\r\u2028\u2029]*(event|data):/m.test(head);
    if (streamed && res.ok) return { verdict: "likely", detail: "event stream at /ask (NLWeb streams by default)" };
    if (json && res.ok) return { verdict: "maybe", detail: "JSON at /ask (HTTP " + res.status + "), NLWeb-shaped" };
    // A refusal that NAMES the required parameter is the strongest evidence this
    // probe can get without sending a query, and it was being read as absence.
    // `query` is required by the spec, so a conforming server has to refuse a
    // bare knock; ours answers 400 with `"parameter": "query"` and its own lens
    // called that no endpoint at all. The discriminator against the 410/412/429
    // bot walls in the note above is that they refuse the REQUEST and never
    // mention a parameter they have no concept of.
    if (json && (res.status === 400 || res.status === 422) && /\bquery\b/.test(head)) {
      return { verdict: "likely", detail: "HTTP " + res.status + " at /ask asking for `query` by name" };
    }
    // 401 is the one refusal that still evidences a door, and only when the
    // origin says how to open it. Same rule lensProbeMcp already applies to a
    // 401 at /mcp, so the two door probes agree about what a locked door is.
    const www = res.headers.get("www-authenticate") || "";
    if (json && res.status === 401 && www) return { verdict: "likely", detail: "401 + WWW-Authenticate at /ask (auth-gated endpoint)" };
    // A 5xx is our probe failing to get an answer, not the site lacking a door;
    // `unknown` is what the doors tier already renders as "never answered".
    if (res.status >= 500) return { verdict: "unknown", detail: "HTTP " + res.status + " at /ask: origin did not answer" };
    return { verdict: "no", detail: "HTTP " + res.status + (ct ? " " + ct : "") };
  } catch (e) {
    return { verdict: "unknown", detail: "probe failed", error: probeErrorText(e) };
  }
}

// ── agent readiness rubric -------------------------------------------------
// A local, evidence-backed implementation of the public IsItAgentReady rubric.
// The score is intentionally transparent: pass / (pass + fail + unknown),
// with neutral emerging-commerce checks excluded. A site can inspect exactly
// why a point moved instead of receiving an opaque vendor verdict.
const LENS_READINESS_META = {
  robotsTxt: { category: "discoverability", label: "robots.txt" },
  sitemap: { category: "discoverability", label: "Sitemap" },
  linkHeaders: { category: "discoverability", label: "Link headers" },
  dnsAid: { category: "discoverability", label: "DNS-AID" },
  markdownNegotiation: { category: "contentAccessibility", label: "Markdown negotiation" },
  robotsTxtAiRules: { category: "botAccessControl", label: "AI bot rules" },
  contentSignals: { category: "botAccessControl", label: "Content Signals" },
  webBotAuth: { category: "botAccessControl", label: "Web Bot Auth" },
  apiCatalog: { category: "discovery", label: "API Catalog" },
  oauthDiscovery: { category: "discovery", label: "OAuth discovery" },
  oauthProtectedResource: { category: "discovery", label: "OAuth Protected Resource" },
  authMd: { category: "discovery", label: "Auth.md" },
  mcpServerCard: { category: "discovery", label: "MCP Server Card" },
  a2aAgentCard: { category: "discovery", label: "A2A Agent Card", optional: true, countInScore: false },
  agentSkills: { category: "discovery", label: "Agent Skills" },
  webMcp: { category: "discovery", label: "WebMCP" },
  x402: { category: "commerce", label: "x402", optional: true, countInScore: false },
  mpp: { category: "commerce", label: "MPP", optional: true, countInScore: false },
  ucp: { category: "commerce", label: "UCP", optional: true, countInScore: false },
  acp: { category: "commerce", label: "ACP", optional: true, countInScore: false },
  ap2: { category: "commerce", label: "AP2", optional: true, countInScore: false },
  // The EXECUTION half, imported so the CLI check and this rubric cannot drift
  // into two different definitions of the same two questions.
  ...EXECUTION_META,
};

const LENS_READINESS_CATEGORIES = [
  { key: "discoverability", label: "Discoverability", countInScore: true },
  { key: "contentAccessibility", label: "Content Accessibility", countInScore: true },
  { key: "botAccessControl", label: "Bot Access Control", countInScore: true },
  { key: "discovery", label: "API, Auth, MCP & Skill Discovery", countInScore: true },
  { key: "commerce", label: "Commerce", countInScore: false },
  // Last, because it is the only category that needs a real browser and so the
  // only one that is usually neutral. Everything above it is a declaration
  // audit: this asks what an engine DID with the page. Measured 2026-08-12,
  // aadhar.sh passed all twenty declared checks on a day its homepage rendered
  // twelve blank squares and every page threw.
  { key: "execution", label: "Execution in an agent browser", countInScore: true },
];

function lensReadinessItem(key, status: ReadinessStatus, detail, notApplicable = false): LensReadinessCheck {
  const meta = LENS_READINESS_META[key];
  const item: LensReadinessCheck = {
    key,
    category: meta.category,
    label: meta.label,
    status,
    detail,
    optional: !!meta.optional,
    countInScore: meta.countInScore !== false && !meta.optional,
  };
  if (notApplicable) item.notApplicable = true;
  return item;
}

// EVERY FIELD IS OPTIONAL, which is what the body already assumed: each one is
// read behind a truthiness guard, and `execution` is legitimately null whenever
// the browser budget was spent. Left to inference the destructure makes all ten
// REQUIRED, so a caller that supplies nine (the rubric tests, which pass a base
// object without sitemapDeclared) fails on the shape rather than the behaviour.
export function lensReadiness({
  headers,
  robots,
  sitemap,
  sitemapDeclared,
  terms,
  discovery,
  agent,
  openapi,
  botViews,
  execution,
}: {
  headers?: any;
  robots?: any;
  sitemap?: any;
  sitemapDeclared?: any;
  terms?: any;
  discovery?: any;
  agent?: any;
  openapi?: any;
  botViews?: any;
  execution?: any;
}) {
  // Keyed by check name, valued by whatever lensReadinessItem produces. Derived
  // from the producer rather than hand-written, so adding a field there cannot
  // leave a second copy here describing the old shape. Without it Object.values
  // below yields unknown[] and every `item.status` read fails.
  const items: Record<string, ReturnType<typeof lensReadinessItem>> = {};
  const robotsParsed = robots && robots.ok ? lensParseRobots(robots.body || "") : null;
  const robotsRules = robotsParsed && (robotsParsed ? robotsParsed.groups.length : 0) > 0;
  // Gate the "AI bot rules" STATUS on actually-named agents. Keying it on
  // robotsRules (= "any User-agent group exists") passed a robots.txt carrying
  // nothing but `User-agent: *` on a check whose own fix copy says to declare
  // explicit GPTBot/ClaudeBot/CCBot rules — this site scored that unearned pass on
  // its own scan. The predicate already existed; it just lived in the detail string.
  const namedAiRules = !!(
    robotsRules && robotsParsed.groups.some((g) => g.agents.some((a) => a !== "*" && /bot|crawler|extended|spider|anthropic|openai|claude/i.test(a)))
  );
  const link = String((headers && headers.link) || "");
  const usefulLinks = (link.match(/rel\s*=\s*["']?(?:sitemap|alternate|service-doc|service-desc|api-catalog)/gi) || []).length;
  const botAuth = lensJsonVerdict(discovery && discovery.webBotAuth, (j) => Array.isArray(j.keys) && j.keys.length > 0);
  const oauthOpen = lensJsonVerdict(
    discovery && discovery.oauthDiscovery && discovery.oauthDiscovery.openidConfiguration,
    (j) => !!(j.issuer || j.authorization_endpoint || j.token_endpoint),
  );
  const oauthServer = lensJsonVerdict(
    discovery && discovery.oauthDiscovery && discovery.oauthDiscovery.oauthAuthorizationServer,
    (j) => !!(j.issuer || j.token_endpoint || j.authorization_endpoint),
  );
  const oauthResource = lensJsonVerdict(discovery && discovery.oauthProtectedResource, (j) => !!(j.resource || j.authorization_servers || j.scopes_supported));
  const mcpCard = lensJsonVerdict(discovery && discovery.mcpServerCard, (j) => !!(j.serverInfo || j.server || j.name || j.capabilities));
  const skills = lensJsonVerdict(discovery && discovery.agentSkills, (j) => Array.isArray(j.skills));
  const ucp = lensJsonVerdict(discovery && discovery.commerce && discovery.commerce.ucp, (j) => !!(j.protocol || j.version || j.services || j.capabilities));
  const acp = lensJsonVerdict(
    discovery && discovery.commerce && discovery.commerce.acp,
    (j) => !!(j.protocol || j.api_base_url || j.capabilities || j.services),
  );
  const ap2 = lensJsonVerdict(discovery && discovery.commerce && discovery.commerce.ap2, (j) => !!(j.protocol || j.version || j.capabilities));
  // A pass is still a pass: a keyless site that publishes OAuth anyway gets
  // the credit. Anything else on a declared-keyless site is not applicable.
  const keyless = lensKeylessDeclaration(openapi);
  const authorityItem = (key, status: ReadinessStatus, detail) =>
    keyless && status !== "pass" ? lensReadinessItem(key, "neutral", "not applicable: " + keyless, true) : lensReadinessItem(key, status, detail);

  items.robotsTxt = lensReadinessItem(
    "robotsTxt",
    robots && robots.ok ? "pass" : robots && (robots.status === 404 || robots.status === 410) ? "fail" : "unknown",
    robots && robots.ok
      ? "valid response with " + (robotsParsed ? robotsParsed.groups.length : 0) + " User-agent group(s)"
      : "robots.txt did not return a readable 200",
  );
  // Two probes, best-of: the conventional /sitemap.xml and whatever robots.txt
  // DECLARED, which is the authoritative location and often a different path.
  // Each is validated rather than trusted for answering 200 — see
  // lensSitemapVerdict for why a bare `ok` was manufacturing passes.
  const sitemapCandidates = [
    { probe: sitemap, verdict: lensSitemapVerdict(sitemap), declared: false },
    { probe: sitemapDeclared, verdict: lensSitemapVerdict(sitemapDeclared), declared: true },
  ].filter((c) => c.probe);
  const sitemapHit = sitemapCandidates.find((c) => c.verdict.valid);
  const sitemapCompressed = sitemapCandidates.find((c) => c.verdict.compressed);
  const sitemapAnswered = sitemapCandidates.some((c) => c.probe.ok || c.probe.status === 404 || c.probe.status === 410);
  items.sitemap = lensReadinessItem(
    "sitemap",
    sitemapHit ? "pass" : sitemapCompressed || !sitemapAnswered ? "unknown" : "fail",
    sitemapHit
      ? "sitemap answered with " +
          sitemapHit.verdict.entries +
          " URL entr" +
          (sitemapHit.verdict.entries === 1 ? "y" : "ies") +
          (sitemapHit.declared ? " (at the location robots.txt declares)" : "")
      : sitemapCompressed
        ? sitemapCompressed.verdict.reason
        : sitemapCandidates.length
          ? sitemapCandidates[sitemapCandidates.length - 1].verdict.reason
          : "sitemap.xml was not found or did not answer",
  );
  items.linkHeaders = lensReadinessItem(
    "linkHeaders",
    usefulLinks ? "pass" : "fail",
    usefulLinks ? usefulLinks + " agent-useful Link relation(s)" : "no agent-useful Link relations on the fetched response",
  );
  items.dnsAid = lensReadinessItem(
    "dnsAid",
    discovery && discovery.dnsAid && discovery.dnsAid.ok ? (discovery.dnsAid.found ? "pass" : "fail") : "unknown",
    discovery && discovery.dnsAid && discovery.dnsAid.found ? "DNS-AID record found" : "no DNS-AID record found at the checked discovery names",
  );
  // A probe that never ran cannot be a "fail". lensProbeMdNego sets `note` ONLY when
  // it produced no real answer ("probe failed", or "not probed (non-HTML target)");
  // a genuine negative carries contentType/status and no note. Keying on the exact
  // string "probe failed" let the not-probed case fall through to fail and then
  // assert "Accept: text/markdown stayed non-markdown" about a request never sent —
  // the same fabrication the agent-doors tier already refuses to make.
  const mdNego = (agent && agent.mdNegotiation) || null;
  items.markdownNegotiation = lensReadinessItem(
    "markdownNegotiation",
    mdNego && mdNego.supported ? "pass" : mdNego && mdNego.note ? "unknown" : "fail",
    mdNego && mdNego.supported ? "same URL returned text/markdown" : mdNego && mdNego.note ? mdNego.note : "Accept: text/markdown stayed non-markdown",
  );
  items.robotsTxtAiRules = lensReadinessItem(
    "robotsTxtAiRules",
    robots && robots.ok ? (namedAiRules ? "pass" : "fail") : "unknown",
    namedAiRules
      ? "named AI bot rules found"
      : robotsRules
        ? "wildcard rules apply to crawlers, no AI crawler is named"
        : "robots policy could not be evaluated",
  );
  items.contentSignals = lensReadinessItem(
    "contentSignals",
    terms && terms.robotsUnknown ? "unknown" : terms && terms.signals && terms.signals.length ? "pass" : "fail",
    terms && terms.signals && terms.signals.length ? terms.signals.length + " Content-Signal directive(s)" : "no Content-Signal directive found",
  );
  items.webBotAuth = lensReadinessItem("webBotAuth", botAuth.status, botAuth.detail);
  items.apiCatalog = lensReadinessItem(
    "apiCatalog",
    agent && agent.apiCatalog && agent.apiCatalog.present ? "pass" : agent && agent.apiCatalog && agent.apiCatalog.unknown ? "unknown" : "fail",
    agent && agent.apiCatalog && agent.apiCatalog.present ? agent.apiCatalog.detail : "no valid API Catalog linkset",
  );
  items.oauthDiscovery = authorityItem(
    "oauthDiscovery",
    oauthOpen.status === "pass" || oauthServer.status === "pass"
      ? "pass"
      : oauthOpen.status === "unknown" || oauthServer.status === "unknown"
        ? "unknown"
        : "fail",
    oauthOpen.status === "pass" || oauthServer.status === "pass" ? "OAuth or OIDC discovery metadata found" : "no valid OAuth/OIDC discovery document",
  );
  items.oauthProtectedResource = authorityItem("oauthProtectedResource", oauthResource.status, oauthResource.detail);
  items.authMd = authorityItem(
    "authMd",
    discovery && discovery.authMd && discovery.authMd.ok && String(discovery.authMd.body || "").trim()
      ? "pass"
      : discovery && discovery.authMd && discovery.authMd.error
        ? "unknown"
        : "fail",
    discovery && discovery.authMd && discovery.authMd.ok ? "auth.md answered" : "no auth.md registration guide",
  );
  items.mcpServerCard = lensReadinessItem("mcpServerCard", mcpCard.status, mcpCard.detail);
  // Same unknown arm as apiCatalog above. lensJsonDoor has always marked an
  // unanswered agent-card probe `unknown`, and this check read only `present`,
  // so a refused probe was graded as a site with no card.
  items.a2aAgentCard = lensReadinessItem(
    "a2aAgentCard",
    agent && agent.agentCard && agent.agentCard.present ? "pass" : agent && agent.agentCard && agent.agentCard.unknown ? "unknown" : "fail",
    agent && agent.agentCard && agent.agentCard.present
      ? agent.agentCard.detail
      : agent && agent.agentCard && agent.agentCard.unknown
        ? "the agent card probe did not answer"
        : "no valid A2A Agent Card",
  );
  items.agentSkills = lensReadinessItem("agentSkills", skills.status, skills.detail);
  items.webMcp = lensReadinessItem(
    "webMcp",
    agent && agent.webmcp && agent.webmcp.found ? "pass" : "fail",
    agent && agent.webmcp && agent.webmcp.found
      ? agent.webmcp.kind === "bridge"
        ? "a CDN-injected bridge loads this origin's MCP tools into the page"
        : "modelContext call sites in the page"
      : "no WebMCP marker found in the fetched HTML",
  );
  items.x402 = lensReadinessItem(
    "x402",
    terms && terms.paid && terms.paid.http402 ? "pass" : "neutral",
    terms && terms.paid && terms.paid.http402 ? "HTTP 402 payment requirement observed" : "not observed (optional; not scored)",
  );
  const openapiText = openapi && openapi.ok ? String(openapi.body || "") : "";
  items.mpp = lensReadinessItem(
    "mpp",
    /x-payment-info|mpp/i.test(openapiText) ? "pass" : "neutral",
    /x-payment-info|mpp/i.test(openapiText) ? "payment metadata found in OpenAPI" : "not observed (optional; not scored)",
  );
  items.ucp = lensReadinessItem(
    "ucp",
    ucp.status === "pass" ? "pass" : "neutral",
    ucp.status === "pass" ? "UCP-shaped discovery metadata found" : "not observed (optional; not scored)",
  );
  items.acp = lensReadinessItem(
    "acp",
    acp.status === "pass" ? "pass" : "neutral",
    acp.status === "pass" ? "ACP-shaped discovery metadata found" : "not observed (optional; not scored)",
  );
  items.ap2 = lensReadinessItem(
    "ap2",
    ap2.status === "pass" ? "pass" : "neutral",
    ap2.status === "pass" ? "AP2-shaped discovery metadata found" : "not observed (optional; not scored)",
  );

  // Execution rides whatever agent-browser evidence this scan happens to hold.
  // With none, both come back `neutral`: shown in the grid, excluded from the
  // score. That is deliberate and is the opposite of how `unknown` is treated
  // above. An unknown DECLARED check means we asked and the site did not
  // answer, which is the site's fact. An unmeasured execution check means our
  // browser budget was spent, which is OURS, and docking a stranger's score for
  // our rate limit would make the number dishonest.
  const exec = executionChecks(execution);
  items.agentScripts = lensReadinessItem("agentScripts", exec.agentScripts.status, exec.agentScripts.detail);
  items.agentMedia = lensReadinessItem("agentMedia", exec.agentMedia.status, exec.agentMedia.detail);

  const categories = LENS_READINESS_CATEGORIES.map((category) => {
    const values = Object.values(items).filter((item) => item.category === category.key && item.countInScore && item.status !== "neutral");
    const passed = values.filter((item) => item.status === "pass").length;
    return {
      key: category.key,
      label: category.label,
      score: values.length ? Math.round((passed / values.length) * 100) : 0,
      passed,
      total: values.length,
      checkCount: Object.values(items).filter((item) => item.category === category.key).length,
      countInScore: category.countInScore,
    };
  });
  const counted = Object.values(items).filter((item) => item.countInScore && item.status !== "neutral");
  const passed = counted.filter((item) => item.status === "pass").length;
  const overall = counted.length ? Math.round((passed / counted.length) * 100) : 0;
  const actionSurface = !!(agent && agent.strategy && agent.strategy.action && agent.strategy.action.length);
  const strongPublishing = items.markdownNegotiation.status === "pass" && items.contentSignals.status === "pass" && items.linkHeaders.status === "pass";
  const baseline = items.robotsTxt.status === "pass" || items.sitemap.status === "pass";
  const ladder = actionSurface ? 5 : strongPublishing ? 3 : baseline ? 1 : 0;
  // The ladder reads ONE signal per rung, and the score reads twenty. Left
  // alone the two contradict each other in public: github.com scored 13/100 and
  // was labelled Agent-Native, walmart.com 27/100 and the same, because a
  // single door probe outranks every failed check beneath it. So a rung may
  // claim at most ONE step beyond what the breadth of the score supports.
  //
  // One step rather than zero on purpose. The top rung is a claim about
  // CAPABILITY, and a site can genuinely ship a working agent interface while
  // publishing none of the metadata the other checks look for — that site
  // deserves to outrank its score. What it may not do is outrun the whole
  // rubric by four rungs on the strength of one probe.
  const RUNGS = [0, 1, 3, 5];
  const supported = Math.floor(overall / 20) + 1;
  const ceiling = RUNGS.filter((rung) => rung <= supported).pop() ?? 0;
  const number = Math.min(ladder, ceiling);
  const LEVEL_NAMES = { 0: "Not Ready", 1: "Basic Web Presence", 3: "Agent-Readable", 5: "Agent-Native" };
  const level = { number, name: LEVEL_NAMES[number] };
  // Say so when the cap bit, rather than quietly publishing a smaller number
  // than the evidence produced — the reader is owed the disagreement.
  const levelNote =
    number < ladder
      ? `one signal supports ${LEVEL_NAMES[ladder]}, but ${overall}/100 of the rubric passed, so the level is held at ${LEVEL_NAMES[number]}`
      : null;
  // ship the label with each action: LENS_READINESS_META already owns it, so the
  // client should render it off the envelope rather than keep a second copy that
  // silently wins and drifts when a label is renamed here.
  const nextActions = Object.values(items)
    .filter((item) => item.status === "fail" && item.countInScore)
    .slice(0, 5)
    .map((item) => ({ key: item.key, label: item.label }));
  return {
    overall,
    level: level.number,
    levelName: level.name,
    levelNote,
    categories,
    checks: items,
    counted: counted.length,
    passed,
    keyless,
    scoringNote:
      "Passes divided by pass + fail + unknown; neutral checks are shown but excluded. Execution checks stay neutral until an agent browser has actually rendered the page, so a spent render budget never costs a site points. The authority checks are neutral (not applicable) on a site whose OpenAPI document declares every operation keyless.",
    nextActions,
    botViews: botViews || [],
  };
}
