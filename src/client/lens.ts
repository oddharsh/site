// lens.js — client behavior for /lens ("The Other Web").
//
// Calls the server-side /lens/fetch engine (CORS blocks the browser from
// fetching arbitrary origins itself), then renders the result through eleven
// machine "lenses" (LENS_LABEL below has them all), next to a plain human read
// and an opt-in Browser Run render. Secondary tabs, Readiness, Delta, and Vs
// load lazily via ES dynamic import; the five opt-in action tabs (Reader, Wire,
// Tools, NLWeb, Markdown) load their islands on first click.
import type * as LensDelta from "./lens-delta.js";
import type { LensUiKit } from "./lens-kit.js";
import type * as LensPanels from "./lens-panels.js";
import type * as LensReadiness from "./lens-readiness.js";
import type * as LensVs from "./lens-vs.js";
import type { LensWebMcpBridge } from "./lens-webmcp.js";

type LensPanelsMod = typeof LensPanels;
type LensReadinessMod = typeof LensReadiness;
type LensDeltaMod = typeof LensDelta;
type LensVsMod = typeof LensVs;
/** One opt-in tab. `state` is null before a run, { pending: true } during one, then the run's answer. */
interface LensIsland {
  render(state: any): string;
  /** Always resolves: a request that fails resolves to a state that says so. */
  run(targetUrl: string, question: string): Promise<any>;
  /** Fill in what the pane builds as nodes, after its HTML lands. */
  bind?(pane: HTMLElement, state: any): void;
}

interface LensBrowserIsland {
  mount: (...args: any[]) => any;
  run: (...args: any[]) => any;
}

let connectWebMcpImpl: ((wmBridge: LensWebMcpBridge) => void) | null = null;

/** Wire the lazy WebMCP registrar to this window's live handlers. */
export function connectWebMcp(wmBridge: LensWebMcpBridge): void {
  connectWebMcpImpl?.(wmBridge);
}

(() => {
  // The local parse layer. Keep lens.ts a 0-dependency leaf module: a static
  // `import` of lens-kit.js would add a serial 2nd RTT and +480 B brotli to
  // every cold /lens hydration, even when no feature island is opened.
  /* oxlint-disable no-restricted-syntax -- a hand-rolled parser is made
     of typeof; keeping the checks here rather than at each use is the point. */
  function asRecord(v) {
    return v !== null && typeof v === "object" && !Array.isArray(v) ? v : null;
  }
  function asText(v) {
    return typeof v === "string" && v !== "" ? v : null;
  }
  /* oxlint-enable no-restricted-syntax */

  var form = document.getElementById("lx-form");
  if (!form) return; // not the /lens page

  // The /lens shell renders every element below. The ones read without a null
  // check come through need(), so a shell missing one stops here with its id.
  function need<T extends HTMLElement>(id: string, kind: { new (): T; prototype: T }): T {
    var el = document.getElementById(id);
    if (el instanceof kind) return el;
    throw new Error("lens: #" + id + " is missing or not a " + kind.name);
  }
  var urlInput = need("lx-url", HTMLInputElement);
  var panes = need("lx-panes", HTMLElement);
  var humanBody = need("lx-human-body", HTMLElement);
  var machineBody = need("lx-machine-body", HTMLElement);
  var machineTop = document.getElementById("lx-machine-top");
  // The machine pane's single scroller, wrapping the static block, the tab
  // strip and the lens report. Null on any older cached shell, which every use
  // guards for.
  var machineScroll = document.getElementById("lx-machine-scroll");
  var browserBody = need("lx-browser-body", HTMLElement);
  var machineH = need("lx-machine-h", HTMLElement);
  var humanH = document.getElementById("lx-human-h");
  var modeNote = document.getElementById("lx-mode-note");
  var statusBar = need("lx-status", HTMLElement);
  var toolbar = document.getElementById("lx-toolbar");
  var vsRow = document.getElementById("lx-addr-vs");
  var vsInputEl = document.getElementById("lx-url-vs");
  var vsInput = vsInputEl instanceof HTMLInputElement ? vsInputEl : null;
  var vsToggle = document.getElementById("lx-vs-toggle");
  var vsCloseBtn = document.getElementById("lx-vs-close");
  var vsSection = need("lx-vs", HTMLElement);

  var data: any = null; // last successful HTTP envelope

  var browserData: any = null; // last opt-in Browser Run snapshot
  // The post-interaction snapshot lives BESIDE the plain one, never on top of
  // it: overwriting browserData would destroy the "before" half of the only
  // comparison this feature exists to make.

  var browserRecipeData: any = null;
  var view = "both"; // both | human | machine | browser | delta
  var lens = "anatomy"; // default = the raw observation; must match lensState() in _worker.js/lens.js
  function emptySwitches() {
    return { markdown: false, semantic: false, contract: false, authority: false, receipt: false, dictionary: false, ech: false };
  }
  var counterfactuals: ReturnType<typeof emptySwitches>;
  function activeSwitches() {
    return Object.keys(counterfactuals).filter((key) => counterfactuals[key]);
  }
  // Only the full result becomes tab data. A preview can populate the
  // human pane without implying discovery has finished.
  type Scan = { url: string; phase: "page" | "discovery"; controller: AbortController };
  var activeScan: Scan | null = null;
  var humanPage: any = null;
  type Snapshot = { controller: AbortController; state: "pending" | "loaded" | "failed"; error?: string };
  var snapshot: Snapshot | null = null;
  var browserBusy = false;
  var vsMode = false; // head-to-head: #lx-vs shown, single-scan chrome .lx-off
  var comparison: AbortController | null = null;

  var vsData: any = null; // last head-to-head payload, so a WebMCP caller can read what is on screen

  var lastShotUrl: any = null; // the live snapshot object URL, revoked before the next mint / on decode

  // The server-rendered tab strip owns the labels and the allowed deep links.
  const tabButtons = document.querySelectorAll<HTMLButtonElement>(".lx-tab[data-lens]");
  const LENS_LABEL: Record<string, string> = Object.create(null);
  tabButtons.forEach((button) => {
    const key = button.dataset.lens;
    if (key) LENS_LABEL[key] = button.textContent.trim();
  });
  var lenses = Object.keys(LENS_LABEL);

  var nlwebQuery = ""; // the visitor's question, kept across re-renders

  var cloudflareData: any = null; // normalized result from Cloudflare's public scanner
  var cloudflareBusy = false;

  function esc(s) {
    return String(s == null ? "" : s)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }
  // ── glossary ──────────────────────────────────────────────────────────────
  // The definitions are the worker's (one copy, serialized into the page as
  // #lx-glossary), because the same term gets marked up from both sides: the
  // worker owns the facts rail, this file owns the checks. A second hand-kept
  // copy here is exactly the drift the /*luq-data*/ pattern exists to avoid.
  var GLOSS = (() => {
    try {
      var el = document.getElementById("lx-glossary");
      return el && el.textContent ? JSON.parse(el.textContent) : {};
    } catch (e) {
      return {};
    }
  })();
  // Flattened [key, spelling] pairs, longest spelling first so "llms.txt" is
  // never eaten by a shorter overlap. A term may carry alt spellings because the
  // checks say "Link relations" where the glossary says "Link headers".

  var GLOSS_SPELLINGS: [any, string][] = [];
  Object.keys(GLOSS).forEach((key) => {
    [GLOSS[key].label].concat(GLOSS[key].alt || []).forEach((s) => {
      GLOSS_SPELLINGS.push([key, s]);
    });
  });
  GLOSS_SPELLINGS.sort((a, b) => {
    return b[1].length - a[1].length;
  });

  // Mirrors glossify() in _worker.js/lens.js. Input MUST already be escaped:
  // this inserts real tags, and only esc() having removed every < and > makes
  // that safe. First occurrence per term per string.
  // hoistLive flips once the rich surface is wired. While it is false (touch, no
  // module support, hoist.js failed to load) every term carries a title, which is
  // the browser's own tooltip and the honest fallback. Once true, new markup omits
  // it so the native tip never stacks on top of the XP one.
  var hoistLive = false;

  // Hand-placed term, for strings that are ASSEMBLED HTML rather than escaped
  // text. glossify() must never be pointed at those: it inserts tags by regex and
  // is only safe because esc() has already removed every < and > from its input.
  // Give it a string containing <b> and a future edit adding an attribute puts a
  // match inside a tag. So: glossify() for escaped text, term() for markup.
  function term(key, text) {
    var g = GLOSS[key];
    if (!g) return esc(text);
    return '<abbr class="lx-term" data-t="' + esc(key) + '"' + (hoistLive ? "" : ' title="' + esc(g.plain) + '"') + ">" + esc(text) + "</abbr>";
  }

  // Boundary rules mirror glossify() in _worker.js/lens.js, including the two
  // trailing lookaheads: (?![\w-]) alone rejected "robots.txt." at the end of a
  // sentence, so the second one lets a bare period through while still refusing
  // llms.txtfoo and sitemap.xml.gz.
  // ONE LEFT-TO-RIGHT PASS OVER THE SOURCE. Mirrors the worker's rewrite, and for
  // the same reason: the old loop re-matched against its own output, so a term
  // whose spelling appears inside an emitted attribute got wrapped a second time.
  // "agent" inside data-t="agent-card" is the case that caught it. Reading `src`
  // and writing `out` makes that impossible by construction.
  function glossify(escaped, only?: any) {
    var src = String(escaped);
    var seen: Record<string, any> = {};
    var out = "";
    var pos = 0;
    for (;;) {
      var best: { at: number; key: any; text: string } | null = null;
      for (var i = 0; i < GLOSS_SPELLINGS.length; i++) {
        var key = GLOSS_SPELLINGS[i][0],
          spelling = GLOSS_SPELLINGS[i][1];
        if (seen[key]) continue; // one definition per string, not one per spelling
        if (only && only.indexOf(key) === -1) continue;
        var lit = spelling.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        var m = src.slice(pos).match(new RegExp("(^|[^\\w.-])(" + lit + ")(?!\\w)(?!\\.\\w)"));
        if (!m || m.index == null) continue;
        var at = pos + m.index + m[1].length;
        // Leftmost wins; on a tie the longer spelling already claimed the spot,
        // because GLOSS_SPELLINGS is sorted longest-first.
        if (!best || at < best.at) best = { at: at, key: key, text: m[2] };
      }
      if (!best) break;
      seen[best.key] = 1;
      out +=
        src.slice(pos, best.at) +
        '<abbr class="lx-term" data-t="' +
        esc(best.key) +
        '"' +
        (hoistLive ? "" : ' title="' + esc(GLOSS[best.key].plain) + '"') +
        ">" +
        best.text +
        "</abbr>";
      pos = best.at + best.text.length;
    }
    return out + src.slice(pos);
  }

  // The hover surface rides the site's shared engine (hoist.js): top-layer
  // popover, cursor-following, gap-hop dismissal, keyboard-focus anchoring, and
  // the scroll model all come for free. Loaded dynamically and ONLY on a
  // hover-capable pointer, same bargain the homepage strikes with tooltip.js —
  // a touch visitor never fetches an engine that would return a dead surface.
  // The <abbr title> stays the honest fallback for everyone else.
  var coarsePointer = false;
  try {
    coarsePointer = matchMedia("(hover: none)").matches || matchMedia("(pointer: coarse)").matches;
  } catch (e) {
    coarsePointer = false;
  }
  if (!coarsePointer) {
    import("/hoist.js")
      .then((h) => {
        var node = document.getElementById("lx-tip");
        if (!node) return;
        h.createHoist({
          node: node,
          anchorName: "--lx-tip",
          findTarget: (el: Element) => {
            return el && el.closest ? el.closest(".lx-term") : null;
          },
          contentFor: (t) => {
            var key = t.getAttribute("data-t");
            var g = key ? GLOSS[key] : null;
            if (!g) return "";
            return "<b>" + esc(g.label) + "</b>" + esc(g.plain) + (g.more ? "<i>" + esc(g.more) + "</i>" : "");
          },
        });
        hoistLive = true;
        // The shell was server-rendered before this file ran, so its terms already
        // carry the fallback title. Retire those now that the real surface exists;
        // everything rendered from here on is emitted without one.
        var pre = document.querySelectorAll(".lx-term[title]");
        for (var i = 0; i < pre.length; i++) pre[i].removeAttribute("title");
      })
      .catch(() => {});
  }

  function bytes(n) {
    if (n == null) return "?";
    if (n < 1024) return n + " B";
    if (n < 1024 * 1024) return (n / 1024).toFixed(1) + " KB";
    return (n / 1048576).toFixed(2) + " MB";
  }
  function fmtTok(n) {
    if (n >= 1e6) return (n / 1e6).toFixed(1) + "M";
    if (n >= 1000) return (n / 1000).toFixed(1) + "k";
    return String(n);
  }
  function fmtUsd(x) {
    if (x >= 0.1) return "$" + x.toFixed(2);
    if (x >= 0.0005) return "$" + x.toFixed(4);
    if (x > 0) return "<$0.0005";
    return "$0";
  }
  function has(o) {
    return asRecord(o) !== null && Object.keys(o).length > 0;
  }

  // The one-sentence thesis, stated in dollars, shown above every scanned lens so
  // the cost gap is visceral without hunting for the AI-view tab. Built entirely
  // from data.cost (already computed server-side). Null when there's no cost model
  // (non-HTML) so we don't fake a number.
  //
  // Lens's own field score rides here too, since the Compare pane below defaults
  // to the raw observation: analysis on the strip, observation in the pane. The
  // external + extraction opinions stay in Agent-ready?, where their provenance
  // fits; this headline must remain a claim Lens itself earned.
  function verdictStrip() {
    var c = data && data.cost;
    var r = data && data.readiness;
    var field = r && r.field;
    // A button, not a span: the strip's own copy points at Agent-ready?, so the
    // number is the click target that opens it (renderMachine binds it).
    var score =
      field && field.overall != null
        ? '<button class="lx-verdict-score" type="button" title="Lens field evidence: open Agent-ready?">' + esc(field.overall) + "<span>/100</span></button>"
        : "";
    if (!c || !c.tiers || c.tiers.length < 2) {
      return score
        ? '<div class="lx-verdict">' +
            score +
            "Lens observed <b>" +
            esc(field.overall) +
            "/100</b> field access. The independent Cloudflare and Readability inputs sit under <b>Agent-ready?</b>.</div>"
        : "";
    }
    var rate = (c.rates && c.rates[0]) || { usdPerMtok: 3 };
    var base = c.tiers[0];
    // Compare against a realistic clean representation (the markdown rendering),
    // not the headings-only outline — an outline of a heading-light page yields an
    // absurd ×1000+ that reads as hyperbole. Phrase it as "a clean markdown copy"
    // without claiming the site does or doesn't publish one (some, like this one, do).
    var clean =
      c.tiers.filter((t) => {
        return t.key === "markdown";
      })[0] ||
      c.tiers.filter((t) => {
        return t.key === "text";
      })[0] ||
      c.tiers[c.tiers.length - 1];
    var per1 = (base.tokens / 1e6) * rate.usdPerMtok;
    var per1k = per1 * 1000;
    var mult = clean && clean.tokens && clean !== base ? Math.round(base.tokens / clean.tokens) : 0;
    // Sentence order is deliberate. The multiplier used to sit mid-sentence,
    // between the token count and the 1,000-read total, which is the one spot a
    // reader's eye skips. It is the punchline — the whole "this is waste, not
    // cost" argument — so it now ends its own sentence, in the stress position.
    // The free/paid contrast opens, because that is the part that needs no setup.
    var line =
      "A person reads this page for free. A machine pays <b>" +
      fmtUsd(per1) +
      "</b> for the same words, because it chews through " +
      fmtTok(base.tokens) +
      " " +
      term("token", "tokens") +
      " of raw HTML" +
      (mult > 1 ? ". As clean text it would cost <b>&times;" + mult + "</b> less" : "") +
      ". At 1,000 reads that is <b>" +
      fmtUsd(per1k) +
      "</b> of inference, and the publisher collects <b>$0.00</b>.";
    return '<div class="lx-verdict">' + score + line + "</div>";
  }

  function readInitialData() {
    var node = document.getElementById("lx-initial-data");
    if (!node) return null;
    try {
      return JSON.parse(node.textContent || "null");
    } catch (e) {
      return null;
    }
  }
  var initialData = readInitialData();

  // Mode notes coach, they don't caption: each asks for a prediction the pane
  // then confirms or corrects. Keep byte-identical to the modeNote strings in
  // _worker.js/lens.js or the note visibly rewrites on hydrate.
  var MODE_NOTE = {
    both: "Compare puts Human, HTTP Machine, and Browser Run side by side. Predict the machine pane; the miss is the lesson.",
    human: "Human is the page as a person receives it. Every other view subtracts the person.",
    machine: "Machine is an evidence-first briefing. Read claims first, then check each against its evidence.",
    browser: "Browser Run renders after JavaScript beside HTTP. Disagreement reveals a JS dependency.",
    delta: "Delta toggles hypothetical infrastructure. Predict, flip, check.",
  };

  const views = Object.keys(MODE_NOTE);
  function readUrlState() {
    var p = new URLSearchParams(location.search);
    const requestedView = p.get("view") || "";
    const requestedLens = p.get("lens") || "";
    // Seed every key false, then flip the ones named in ?cf=. Both callers REPLACE
    // `counterfactuals` with this object, and the toggle handler guards on
    // hasOwnProperty — so returning only the keys ?cf= mentioned (i.e. none, on a
    // normal visit) left every Delta switch dead and the Readiness projection
    // banner permanently empty. The seed doubles as the allowlist.
    var cf = emptySwitches();
    (p.get("cf") || "").split(",").forEach((key) => {
      if (Object.prototype.hasOwnProperty.call(cf, key)) cf[key] = true;
    });
    return {
      url: p.get("url") || "",
      vs: p.get("vs") || "",
      view: views.includes(requestedView) ? requestedView : "both",
      lens: lenses.includes(requestedLens) ? requestedLens : "anatomy",
      counterfactuals: cf,
    };
  }

  function syncUrl(push) {
    var u;
    try {
      u = new URL(location.href);
    } catch (e) {
      return;
    }
    u.pathname = "/lens";
    ["url", "vs", "view", "lens", "cf"].forEach((key) => {
      u.searchParams.delete(key);
    });
    var raw = urlInput.value.trim();
    if (raw) u.searchParams.set("url", raw);
    // head-to-head state is url + vs, nothing else: view/lens/cf describe the
    // single-scan chrome, which vs mode hides, and a share link that carried
    // them would restore a state the reader cannot see.
    if (vsMode && vsInput && vsInput.value.trim()) {
      u.searchParams.set("vs", vsInput.value.trim());
    } else {
      if (view !== "both") u.searchParams.set("view", view);
      if (lens !== "anatomy") u.searchParams.set("lens", lens);
      var cf = activeSwitches();
      if (cf.length) u.searchParams.set("cf", cf.join(","));
    }
    var next = u.pathname + (u.search || "") + (u.hash || "");
    var current = location.pathname + location.search + location.hash;
    if (next === current) return;
    try {
      // oxlint-disable-next-line typescript/unbound-method -- call below explicitly binds either selected history method
      (push ? history.pushState : history.replaceState).call(history, null, "", next);
    } catch (e) {
      // History calls throw in sandboxed frames and past Safari's rate limit; the view still changes, only the URL lags.
    }
  }

  // The "state of the machine web" exhibit is the cold-start argument. The four
  // headline numbers ride in the rail under the lede, always visible and costing
  // nothing to ignore; the sourced cards stay in an XP dialog so they don't push
  // the panes below the fold. showModal() gives the native focus trap, Esc, and
  // inert-page for free, and returning focus to whichever "?" opened it. Opened
  // only on a click now: the panel used to pop itself open once a session, which
  // meant the tool greeted you with something to dismiss. No-op with no dialog.
  function openStateWeb() {
    var d = document.querySelector<HTMLDialogElement>("#lx-sow-dialog");
    if (d && !d.open && d.showModal) {
      try {
        d.showModal();
      } catch (e) {
        // showModal throws on a dialog that's already open or detached; the click then does nothing.
      }
    }
  }

  // Every tab's result belongs to one scan, so a new scan, an error or Back
  // clears all of them. Tools, NLWeb and Markdown were missing from three copies
  // of this list: site A's catalogue showed on site B, and a request in flight
  // when the next scan started left its tab "pending" for good, because the
  // loader's staleness guard returns without clearing the busy flag.
  function clearScanResults() {
    activeScan?.controller.abort();
    activeScan = null;
    snapshot?.controller.abort();
    snapshot = null;
    humanPage = null;
    if (lastShotUrl) URL.revokeObjectURL(lastShotUrl);
    lastShotUrl = null;
    browserData = null;
    browserRecipeData = null;
    cloudflareData = null;
    browserBusy = false;
    cloudflareBusy = false;
    for (const tab of Object.values(optIn)) {
      tab.state = null;
      tab.busy = false;
    }
  }

  function showError(j) {
    var msg = (j && j.error) || "Something went wrong.";
    data = null;
    clearScanResults();
    machineBody.innerHTML = '<div class="lx-empty">' + esc(msg) + "</div>";
    if (machineTop) machineTop.innerHTML = "";
    humanBody.innerHTML = '<div class="lx-empty">No page to show.</div>';
    renderBrowser();
    if (!vsMode) statusBar.innerHTML = '<span class="err">Failed:</span> <span>' + esc(msg) + "</span>";
  }

  // ---- networking -------------------------------------------------------
  function run(url) {
    url = (url || "").trim();
    if (!url) {
      urlInput.focus();
      return;
    }
    if (vsMode) exitVs(false); // a single scan replaces the head-to-head
    if (activeScan?.url === url) {
      urlInput.value = url;
      syncUrl(false);
      return;
    }
    clearScanResults();
    const scan: Scan = { url, phase: "page", controller: new AbortController() };
    activeScan = scan;
    urlInput.value = url;
    // A new site is a fresh page: don't carry the last scan's Delta switches onto
    // it (a markdown/contract simulation from site A silently misrepresenting site
    // B). Only reset when we already hold data for a *different* URL, so a shared
    // /lens?url=X&cf=… deep link still lands with its switches intact on first load.
    if (data && (data.finalUrl || data.url) !== url) {
      counterfactuals = emptySwitches();
      updateDeltaCount();
    }
    // reflect the scanned URL in the address bar so every scan is a shareable link.
    // replaceState (not pushState): no reload, and repeated scans don't spam the
    // history stack, so Back still leaves /lens cleanly. Pairs with the ?url= autorun
    // at the bottom: open or share /lens?url=<site> and it re-runs the same scan.
    data = null;
    if (machineTop) machineTop.innerHTML = "";
    syncUrl(false);
    humanBody.innerHTML = '<div class="lx-spin">Fetching as AadharshBot&hellip;</div>';
    machineBody.innerHTML = '<div class="lx-spin">Reading the markup&hellip;</div>';
    renderBrowser();
    statusBar.innerHTML = "<span>Fetching <b>" + esc(url) + "</b> server-side&hellip;</span>";

    void loadScan(scan);
    return scan;
  }

  async function loadScan(scan: Scan) {
    const signal = scan.controller.signal;
    const endpoint = "/lens/fetch?url=" + encodeURIComponent(scan.url);
    async function requestPage() {
      const response = await fetch(endpoint + (scan.phase === "page" ? "&phases=page" : ""), { signal });
      if (!response.headers.get("content-type")?.includes("json")) throw new Error("The lens engine returned an unexpected response.");
      return response.json();
    }

    // The cheap preview is optional. Only the full response can report
    // readiness, and only the current request can publish a result.
    try {
      const preview = await requestPage().catch(() => null);
      if (signal.aborted) return;
      scan.phase = "discovery";
      if (preview?.ok) {
        renderHuman(preview);
        renderStatus(preview);
        machineBody.innerHTML = '<div class="lx-spin">Read the page. Checking agent surfaces&hellip;</div>';
      }
      const result = await requestPage();
      if (signal.aborted) return;
      if (!result?.ok) return showError(result);
      publishScan(result);
    } catch (error) {
      if (!signal.aborted) showError({ error: error instanceof Error ? error.message : String(error) });
    } finally {
      if (activeScan === scan) activeScan = null;
    }
  }

  function publishScan(result) {
    data = result;
    renderHuman(result);
    renderMachine();
    renderBrowser();
    renderStatus();
    maybeAutoRunBrowser();
  }

  // ---- head-to-head (vs) ------------------------------------------------
  // The full comparison column/headline renderer lives in lens-vs.js, loaded
  // in parallel with /lens/compare.json so entering vs mode adds zero latency.
  function vsHost(u) {
    try {
      return new URL(u).hostname.replace(/^www\./, "");
    } catch (e) {
      return String(u || "");
    }
  }

  function vsLevelBadge(s) {
    var levelKind = s.level >= 5 ? "ok" : s.level >= 3 ? "" : "warn";
    return badge("Level " + (s.level == null ? "?" : s.level), levelKind, s.levelNote || "");
  }

  function renderVs(payload) {
    if (!versus.mod) {
      vsSection.innerHTML = '<div class="lx-empty">' + esc((payload && payload.error) || "Could not load the comparison view.") + "</div>";
      return;
    }
    vsSection.innerHTML = versus.mod.renderVsHtml(payload, { vsHost: vsHost, vsLevelBadge: vsLevelBadge, kit: uiKit });
  }

  function setVsChrome(on) {
    vsMode = !!on;
    [toolbar, modeNote, panes].forEach((el) => {
      if (el) el.classList.toggle("lx-off", vsMode);
    });
    if (vsSection) vsSection.classList.toggle("lx-off", !vsMode);
    if (vsRow) vsRow.classList.toggle("lx-off", !vsMode && !(vsInput && vsInput.value.trim()));
    if (vsToggle) vsToggle.setAttribute("aria-expanded", vsRow && !vsRow.classList.contains("lx-off") ? "true" : "false");
  }

  function runVs(left, right, push?: any) {
    left = (left || "").trim();
    right = (right || "").trim();
    if (!left || !right) return;
    comparison?.abort();
    const request = new AbortController();
    comparison = request;
    vsData = null;
    urlInput.value = left;
    if (vsInput) vsInput.value = right;
    if (vsRow) vsRow.classList.remove("lx-off");
    setVsChrome(true);
    syncUrl(push !== false);
    vsSection.innerHTML = '<div class="lx-spin">Scanning both sites as AadharshBot&hellip;</div>';
    statusBar.innerHTML = "<span>Comparing <b>" + esc(vsHost(left)) + "</b> and <b>" + esc(vsHost(right)) + "</b> server-side&hellip;</span>";
    Promise.all([
      fetch("/lens/compare.json?left=" + encodeURIComponent(left) + "&right=" + encodeURIComponent(right), { signal: request.signal }).then((r) => r.json()),
      versus.ask(),
    ])
      .then(([j]) => {
        if (request.signal.aborted) return;
        comparison = null;
        vsData = j;
        renderVs(j);
        statusBar.innerHTML =
          j && j.ok
            ? "<span><b>Head-to-head</b></span><span>" +
              esc(vsHost(left)) +
              " vs " +
              esc(vsHost(right)) +
              '</span><span style="margin-left:auto">both fetched server-side as AadharshBot</span>'
            : '<span class="err">Comparison failed:</span> <span>' + esc((j && j.error) || "unknown error") + "</span>";
      })
      .catch((e: unknown) => {
        if (request.signal.aborted) return;
        comparison = null;
        vsSection.innerHTML = '<div class="lx-empty">Network error: ' + esc(e instanceof Error && e.message ? e.message : String(e)) + "</div>";
        statusBar.innerHTML = '<span class="err">Network error.</span>';
      });
    return request;
  }

  function exitVs(writeHistory) {
    comparison?.abort();
    comparison = null;
    vsData = null;
    urlInput.value = activeScan?.url || data?.url || data?.finalUrl || "";
    if (vsInput) vsInput.value = "";
    setVsChrome(false);
    if (writeHistory !== false) syncUrl(true);
    if (data || humanPage) renderStatus(data || humanPage);
    else if (activeScan) statusBar.textContent = "Fetching " + activeScan.url;
    else statusBar.innerHTML = "<span>Idle. Nothing is fetched until you ask, and then just once, server-side, with no logging.</span>";
  }

  // ---- human pane: a live browser window --------------------------------
  // Framable site → embed it live (loaded by your browser, your session, like
  // a real tab). Site that forbids framing → a server-side Browser Run
  // screenshot. Neither available → the readable-text reader as a last resort.
  function setHumanH(badge, sub) {
    var el = document.getElementById("lx-human-h");
    if (el) el.innerHTML = 'Human view <span class="lx-mode">' + esc(badge) + '</span> <span class="lx-mode-sub">' + esc(sub) + "</span>";
  }
  function bleed(on) {
    humanBody.classList.toggle("is-bleed", !!on);
  }

  function renderHuman(page) {
    const previous = humanPage;
    humanPage = page;
    // Discovery usually confirms the same page. Keep its live browsing
    // context or snapshot request, even if the user has already scrolled.
    if (previous && previous.finalUrl === page.finalUrl && previous.framable === page.framable) {
      if (snapshot && snapshot.state !== "loaded") renderReader(snapshot);
      return;
    }
    snapshot?.controller.abort();
    snapshot = null;
    if (page.framable) {
      bleed(true);
      setHumanH("Live", "loaded by your browser, like a real tab");
      humanBody.innerHTML =
        '<iframe class="lx-frame" src="' +
        esc(page.finalUrl) +
        '" sandbox="allow-same-origin allow-scripts allow-forms allow-popups allow-popups-to-escape-sandbox allow-modals"' +
        ' referrerpolicy="no-referrer-when-downgrade" loading="lazy"></iframe>';
      return;
    }
    void renderShot();
  }

  // Turn a snapshot failure into a sentence somebody watching over your shoulder
  // can follow. The wire strings name the mechanism ("Browser Run returned 422")
  // because that is what a span needs; a reader needs to know whose fault it is
  // and what still works. Falls through to the server's own text whenever that
  // text is already plain, so a new server-side message is never swallowed.
  function shotTrouble(j, status) {
    if (j && j.reason === "budget_spent") return null; // server text is already plain
    if (status === 429) return null;
    if (j && j.error && !/^Browser Run (returned|request failed)/.test(j.error)) return j.error;
    return "A rendered snapshot needs a real headless Chrome, and this one did not come back (upstream said " + (status || "no status") + ")";
  }

  // The reader is immediately usable while the snapshot is in flight.
  async function renderShot() {
    const shotUrl = humanPage.finalUrl;
    const shot: Snapshot = { controller: new AbortController(), state: "pending" };
    snapshot = shot;
    const signal = shot.controller.signal;
    renderReader(shot);
    try {
      const response = await fetch("/lens/shot?url=" + encodeURIComponent(shotUrl), { signal });
      if (!response.ok || !response.headers.get("content-type")?.startsWith("image/")) {
        const reason = await response.json().catch(() => null);
        if (signal.aborted) return;
        shot.state = "failed";
        shot.error = shotTrouble(reason, response.status) || reason?.error || "snapshot failed (" + response.status + ")";
        renderReader(shot);
        return;
      }
      const blob = await response.blob();
      if (signal.aborted) return;
      const url = URL.createObjectURL(blob);
      lastShotUrl = url;
      const img = new Image();
      img.className = "lx-shot";
      img.alt = "Rendered snapshot of " + shotUrl;
      img.onload = img.onerror = () => {
        URL.revokeObjectURL(url);
        if (lastShotUrl === url) lastShotUrl = null;
        if (!signal.aborted && !img.naturalWidth) {
          shot.state = "failed";
          shot.error = "The snapshot could not be displayed";
          renderReader(shot);
        }
      };
      shot.state = "loaded";
      bleed(true);
      setHumanH(
        "Refused",
        (humanPage.frameReason ? "framing refused (" + humanPage.frameReason + ")" : "this site refuses to be framed") + "; a machine's render stands in",
      );
      img.src = url;
      humanBody.replaceChildren(img);
    } catch {
      if (signal.aborted) return;
      shot.state = "failed";
      shot.error = "The snapshot request did not go through";
      renderReader(shot);
    }
  }

  // ---- Browser Run pane --------------------------------------------------
  // Browser Run is deliberately lazy. The normal HTTP scan stays cheap and
  // identified as AadharshBot; this action opts into rendered JavaScript and
  // a separate Cloudflare Browser Run observation.
  function renderBrowser() {
    if (!data) {
      // "Run Browser Run after a URL scan" defined the button by its own name.
      // Say what it does instead: a plain fetch sees the file, this sees the page.
      browserBody.innerHTML =
        '<div class="lx-empty">Scan a URL first.<span>Then this pane fetches it with a real Chrome, so the site\'s JavaScript runs. Many pages look empty until it does.</span></div>';
      return;
    }
    if (!browserRun.mod) {
      browserBody.innerHTML =
        '<div class="lx-browser-intro"><b>Browser Run:</b> rendered HTML, screenshot, Markdown, and accessibility tree.' +
        '<button class="lx-browser-run" type="button" id="lx-browser-run">Run snapshot</button></div>';
      var button = document.getElementById("lx-browser-run");
      if (button) button.addEventListener("click", () => void runBrowser());
      return;
    }
    browserRun.mod.mount(browserBody, data, browserData, runBrowser, browserRecipeData);
  }

  // Browser Run fires itself once a scan lands: the third pane filling on its
  // own is what makes Compare a triptych instead of two panes and a button.
  // Coarse pointers keep the opt-in button (a phone should not spend the 4/min
  // Browser Run budget by default), and a 429 lands in lens-browser.js's
  // Try-again state, so the fallback is the old behavior exactly.
  //
  // It fires the PLAIN render and never a recipe. An interaction has to stay a
  // deliberate click: it spends from the same 3/min budget, and the plain
  // snapshot it produces is the "before" every recipe result is measured
  // against, so it has to happen first anyway.
  function maybeAutoRunBrowser() {
    if (browserData || browserBusy || !data) return;
    if (view !== "both" && view !== "browser") return;
    try {
      if (matchMedia("(hover: none)").matches || matchMedia("(pointer: coarse)").matches) return;
    } catch (e) {
      // Without matchMedia the device counts as a desktop, so the browser pane auto-runs.
    }
    void runBrowser();
  }

  async function runBrowser(recipeId?: any) {
    if (browserBusy || !data) return;
    // A chip handler is an event listener, so it would otherwise pass a
    // MouseEvent in here and encode "[object PointerEvent]" into the query.
    if (asText(recipeId) === null) recipeId = "";
    browserBusy = true;
    // Same staleness guard as the lazy tabs: Browser Run is the slowest call on
    // the page (one rendered session, about 19 s), so a second scan landing
    // first is common, and site A's snapshot must not become site B's. Before
    // this guard it did, and A's still-busy flag refused B's own auto-run.
    const owner = data;
    const stale = () => data !== owner;
    if (!browserRun.mod) {
      warmKit();
      await browserRun.ask();
      if (stale()) return;
    }
    if (!browserRun.mod) {
      browserBusy = false;
      renderBrowser();
      return;
    }
    browserRun.mod.run(
      browserBody,
      data,
      (j) => {
        if (stale()) return;
        browserBusy = false;
        if (recipeId) browserRecipeData = j;
        else browserData = j;
        renderBrowser();
        renderStatus();
      },
      () => {
        // false tells the island this run is stale, so it paints nothing
        if (stale()) return false;
        browserBusy = false;
        return true;
      },
      runBrowser,
      recipeId,
    );
  }

  // The readable view: title + outline + stripped text. It is the FIRST thing
  // the pane shows for an unframable site and the last thing it falls back to,
  // which is why it takes two different notes. `pending` means a snapshot is
  // still in flight, so the header must not yet claim there is none.
  function renderReader(shot: Snapshot) {
    const pending = shot.state === "pending";
    const note = shot.error;
    bleed(false);
    setHumanH(
      "Reader",
      pending ? "embedding blocked, so here is the readable text while a snapshot is fetched" : "embedding blocked, no snapshot, so here is the readable text",
    );
    var a = humanPage.anatomy;
    var out = "";
    if (pending) out = '<div class="lx-fallback-note lx-pending">Asking for a rendered snapshot as well&hellip;</div>';
    else if (note) out = '<div class="lx-fallback-note">' + esc(String(note).replace(/\.\s*$/, "")) + ". Showing the readable text instead.</div>";
    if (!a) {
      humanBody.innerHTML = out + '<div class="lx-empty">No readable text either.</div>';
      return;
    }
    var title = (humanPage.structured && humanPage.structured.title) || "";
    if (title) out += '<div class="lx-h-title">' + esc(title) + "</div>";
    if (a.headings && a.headings.length) {
      out += '<div class="lx-h-outline"><b>Document outline</b><br>';
      for (var i = 0; i < a.headings.length && i < 60; i++) {
        var h = a.headings[i];
        out += '<div style="padding-left:' + (h.level - 1) * 12 + 'px"><span style="color:#9aa">h' + h.level + "</span> " + esc(h.text) + "</div>";
      }
      out += "</div>";
    }
    out += '<div class="lx-h-text">' + esc(a.text || "(no extractable text)") + "</div>";
    humanBody.innerHTML = out;
  }

  // ---- machine pane -----------------------------------------------------
  function section(title, badge, caption, inner) {
    var b = badge ? ' <span class="lx-badge ' + (badge.kind || "") + '">' + esc(badge.text) + "</span>" : "";
    // Captions are the one string in a section that is always PLAIN TEXT the
    // author wrote, so this is the cheapest place to reach every lens at once:
    // one call, and each report's own framing sentence carries its definitions.
    // Titles are deliberately left alone (they are labels, and a hover on a
    // heading reads as a mistake), and kv VALUES are left alone because those
    // are the scanned site's data rather than our prose.
    var c = caption ? '<div class="lx-cap">' + glossify(esc(caption)) + "</div>" : "";
    return '<div class="lx-sec"><div class="lx-sec-h">' + esc(title) + b + "</div>" + c + inner + "</div>";
  }
  function kvTable(obj, order?: any) {
    var keys = order
      ? order.filter((k) => {
          return obj[k] != null && obj[k] !== "";
        })
      : Object.keys(obj);
    if (!keys.length) return '<div class="lx-none">none</div>';
    var rows = keys
      .map((k) => {
        return "<tr><td>" + esc(k) + "</td><td>" + esc(obj[k]) + "</td></tr>";
      })
      .join("");
    return '<table class="lx-kv">' + rows + "</table>";
  }
  function tags(arr) {
    if (!arr || !arr.length) return '<div class="lx-none">none found</div>';
    return (
      '<div class="lx-tags">' +
      arr
        .map((t) => {
          return '<span class="lx-tag">' + esc(t) + "</span>";
        })
        .join("") +
      "</div>"
    );
  }
  function pre(text, light?: any) {
    return '<pre class="lx-pre' + (light ? " lx-pre-light" : "") + '">' + esc(text) + "</pre>";
  }

  function badge(text, kind, title?: any) {
    return '<span class="lx-badge ' + (kind || "") + '"' + (title ? ' title="' + esc(title) + '"' : "") + ">" + esc(text) + "</span>";
  }

  function briefTable(rows) {
    return (
      '<table class="lx-bots"><tr><th>surface</th><th>what a machine can establish</th><th>state</th></tr>' +
      rows
        .map((r) => {
          return '<tr><td class="ua">' + esc(r[0]) + "</td><td>" + esc(r[1]) + "</td><td>" + badge(r[2], r[3]) + "</td></tr>";
        })
        .join("") +
      "</table>"
    );
  }

  var uiKit: LensUiKit = {
    esc: esc,
    bytes: bytes,
    fmtTok: fmtTok,
    fmtUsd: fmtUsd,
    has: has,
    httpText: httpText,
    section: section,
    kvTable: kvTable,
    tags: tags,
    pre: pre,
    badge: badge,
    briefTable: briefTable,
    glossify: glossify,
    term: term,
  };

  // lens.js draws Compare and Raw response itself. Every other view and tab is
  // a script of its own, asked for the first time it shows, so the default load
  // stays lean. `failed` holds until retryFailedIslands() clears it.
  function lazyScript<T>(load: () => Promise<T>, redraw?: () => void) {
    const script = {
      mod: null as T | null,
      failed: false,
      asked: null as Promise<void> | null,
      ask() {
        script.failed = false;
        script.asked ??= load()
          .then(
            (mod) => {
              script.mod = mod;
            },
            () => {
              script.asked = null;
              script.failed = true;
            },
          )
          .then(redraw);
        return script.asked;
      },
    };
    return script;
  }

  const panels = lazyScript<LensPanelsMod>(
    () => import("/lens-panels.js"),
    () => data && renderMachine(),
  );
  const readinessView = lazyScript<LensReadinessMod>(
    () => import("/lens-readiness.js"),
    () => data && lens === "readiness" && renderMachine(),
  );
  const deltaLab = lazyScript<LensDeltaMod>(
    () => import("/lens-delta.js"),
    () => data && view === "delta" && renderMachine(),
  );
  const versus = lazyScript<LensVsMod>(() => import("/lens-vs.js"));
  const browserRun = lazyScript<LensBrowserIsland>(() => import("/lens-browser.js").then((m) => m.LensBrowser));

  // Stands in for a pane whose script isn't here: asks for it, or says it never came.
  function waitingFor(script: { failed: boolean; ask: () => Promise<void> }, name: string, failure: string) {
    if (script.failed) return '<div class="lx-empty">' + failure + "</div>";
    void script.ask();
    return '<div class="lx-spin">Loading ' + name + "&hellip;</div>";
  }

  function panelsCtx() {
    return { data: data, lens: lens, readerData: optIn.reader.state, wireData: optIn.wire.state, kit: uiKit };
  }
  function panelTab(draw: "lensStructured" | "lensAI" | "lensTerms" | "lensDiscovery", name: string) {
    if (panels.mod) return panels.mod[draw](panelsCtx());
    return waitingFor(panels, name, "Could not load " + name + ". Try switching tabs again.");
  }
  // The pieces of other panes that the same script draws: nothing until it's here.
  function panelPiece(draw: "lensFocus" | "agentTrace" | "machineBrief" | "webmcpSection") {
    if (panels.mod) return panels.mod[draw](panelsCtx());
    if (!panels.failed) void panels.ask();
    return "";
  }

  // ONE source of truth for whether a counterfactual surface is published,
  // shared between Delta and Readiness projection.
  var CF_MAP = {
    markdown: { checks: ["markdownNegotiation"] },
    contract: { checks: ["apiCatalog"] },
    authority: { checks: ["oauthProtectedResource", "oauthDiscovery", "authMd"] },
  };
  function cfObserved(key, checks) {
    var m = CF_MAP[key];
    checks = checks || {};
    return !!(
      m &&
      m.checks.some((n) => {
        return checks[n] && checks[n].status === "pass";
      })
    );
  }
  function cfNotApplicable(key, checks) {
    var m = CF_MAP[key];
    checks = checks || {};
    return !!(
      m &&
      m.checks.every((n) => {
        return checks[n] && checks[n].notApplicable;
      })
    );
  }
  function cfUnknown(key, checks) {
    var m = CF_MAP[key];
    checks = checks || {};
    return !!(
      m &&
      !cfObserved(key, checks) &&
      m.checks.some((n) => {
        return checks[n] && checks[n].status === "unknown";
      })
    );
  }
  function cfSatisfied(x) {
    var satisfied = x.observed || !!x.na || !!counterfactuals[x.key];
    return satisfied;
  }

  function deltaView() {
    if (!deltaLab.mod) return waitingFor(deltaLab, "Delta lab", "Could not load the Delta lab. Try switching views again.");
    return deltaLab.mod.deltaViewBody({
      data: data,
      counterfactuals: counterfactuals,
      cfObserved: cfObserved,
      cfNotApplicable: cfNotApplicable,
      cfUnknown: cfUnknown,
      cfSatisfied: cfSatisfied,
      kit: uiKit,
    });
  }

  function bindCounterfactuals() {
    [].forEach.call(machineBody.querySelectorAll(".lx-cf-toggle"), (b) => {
      b.addEventListener("click", () => {
        var key = b.getAttribute("data-cf");
        if (!Object.prototype.hasOwnProperty.call(counterfactuals, key)) return;
        counterfactuals[key] = !counterfactuals[key];
        syncUrl(true);
        renderMachine();
      });
    });
  }

  function readinessStatus(item) {
    if (item.status === "pass") return { text: "pass", kind: "ok" };
    if (item.notApplicable) return { text: "n/a", kind: "off" };
    if (item.status === "neutral") return { text: "optional", kind: "off" };
    if (item.status === "unknown") return { text: "unknown", kind: "warn" };
    return { text: "fix", kind: "warn" };
  }

  function readinessProjection(readiness) {
    var checks = readiness.checks || {};
    var direct = [
      { key: "markdown", label: "Clean machine text" },
      { key: "contract", label: "Action contract" },
      { key: "authority", label: "Delegated authority" },
    ];
    var active = direct.filter((x) => {
      return counterfactuals[x.key] && !cfObserved(x.key, checks) && !cfNotApplicable(x.key, checks);
    });
    if (!active.length) return null;
    var pass = readiness.passed;
    var counted = readiness.counted;
    active.forEach((x) => {
      var c = checks[CF_MAP[x.key].checks[0]];
      if (c && c.countInScore) pass++;
    });
    return {
      score: counted ? Math.round((pass / counted) * 100) : readiness.overall,
      labels: active.map((x) => {
        return x.label;
      }),
    };
  }

  // Every copy button in the machine pane, whichever script drew it: 1 fix, all
  // of them, or a tool's curl. The live region tells a screen reader how it
  // went, and the button's own label tells everyone else.
  var copyStatus = document.createElement("span");
  copyStatus.id = "lx-copy-status";
  copyStatus.setAttribute("role", "status");
  Object.assign(copyStatus.style, { position: "absolute", width: "1px", height: "1px", overflow: "hidden", clipPath: "inset(50%)", whiteSpace: "nowrap" });
  document.body.appendChild(copyStatus);

  function copyTextFor(button: HTMLElement) {
    if (button.matches(".lx-copy-fix")) return button.dataset.fix || "";
    if (button.matches(".lx-tool-copy")) return button.previousElementSibling?.textContent || "";
    // The need score draws its failed checks in the same rows, with no fix to copy.
    var fixes = Array.from(
      machineBody.querySelectorAll<HTMLElement>(".lx-readiness-check[data-status='fail'][data-fix]"),
      (row) => "- " + row.dataset.label + ": " + row.dataset.fix,
    );
    return "Lens readiness fixes for " + (data.finalUrl || data.url) + "\n\n" + fixes.join("\n");
  }
  let restoreLabel = () => {};
  machineBody.addEventListener("click", (e) => {
    const button = e.target instanceof Element ? e.target.closest<HTMLElement>(".lx-copy-fix, .lx-copy-all, .lx-tool-copy") : null;
    if (!button) return;
    // Or a second press would take "Copied" for the button's own name.
    restoreLabel();
    const label = button.textContent;
    const restore = () => {
      button.textContent = label;
    };
    restoreLabel = restore;
    const say = (msg: string) => {
      copyStatus.textContent = copyStatus.textContent === msg ? msg + "\u00A0" : msg;
      button.textContent = msg;
      setTimeout(restore, 1400);
    };
    navigator.clipboard.writeText(copyTextFor(button)).then(
      () => say("Copied"),
      () => say("Copy failed"),
    );
  });

  function lensReadiness() {
    var r = data.readiness;
    if (!r) return '<div class="lx-empty">Readiness checks were unavailable for this origin.</div>';
    var levelWhy = r.levelNote ? '<div class="lx-level-note">' + esc(r.levelNote) + "</div>" : "";
    if (!readinessView.mod) return waitingFor(readinessView, "Readiness view", "Could not load the Readiness view. Try switching tabs again.");
    return readinessView.mod.lensReadinessBody({
      data: data,
      cloudflareData: cloudflareData,
      cloudflareBusy: cloudflareBusy,
      readerData: optIn.reader.state,
      readerBusy: optIn.reader.busy,
      levelWhy: levelWhy,
      projection: readinessProjection(r),
      readinessStatus: readinessStatus,
      kit: uiKit,
    });
  }

  // A null prototype keeps inherited names out of tab dispatch.
  const LENS_FN: Record<string, () => string> = Object.create(null);
  LENS_FN.readiness = lensReadiness;
  LENS_FN.anatomy = lensAnatomy;
  LENS_FN.reader = () => optInPane("reader");
  LENS_FN.wire = () => optInPane("wire");
  LENS_FN.structured = () => panelTab("lensStructured", "Structured view");
  LENS_FN.ai = () => panelTab("lensAI", "AI view");
  LENS_FN.terms = () => panelTab("lensTerms", "Terms view");
  LENS_FN.discovery = () => panelTab("lensDiscovery", "Discovery view");
  LENS_FN.tools = () => optInPane("tools") + panelPiece("webmcpSection");
  LENS_FN.nlweb = () => optInPane("nlweb");
  LENS_FN.markdown = () => optInPane("markdown");

  function renderMachine() {
    // Header no longer repeats the lens name: the tab strip inside the pane
    // carries it. Must match machineHeader in _worker.js/lens.js renderLensShell.
    machineH.innerHTML = view === "delta" ? "Delta view &middot; What changes" : "Machine view";
    updateDeltaCount();
    // Everything ABOVE the tab strip is what no tab changes, as one continuous
    // block: the score and the dollar line (one claim about the whole URL), the
    // agent trace (one task attempted against it), and the machine briefing
    // (the observed document, the affordance table, the copyable brief, the
    // boundaries). Everything the tabs steer is one continuous block in the
    // body under them. Machine view is the only view that fills this slot, and
    // the score used to be missing from it entirely: verdictStrip() rode above
    // the body in every OTHER view, so switching to Machine dropped the /100
    // the Compare pane had just shown. This runs BEFORE the no-data bail so a
    // reset cannot leave the last scan's verdict pinned over an empty pane.
    if (machineTop) machineTop.innerHTML = data && view === "machine" ? verdictStrip() + panelPiece("agentTrace") + panelPiece("machineBrief") : "";
    if (!data) {
      return;
    }
    var fn = LENS_FN[lens] || lensAnatomy;
    var body = view === "machine" ? panelPiece("lensFocus") + fn() : view === "delta" ? deltaView() : fn();
    // the dollar thesis rides above every scanned lens except Delta (which runs its
    // own no-score narrative). Machine view already leads with the briefing/trace.
    if (view !== "delta" && view !== "machine") body = verdictStrip() + body;
    machineBody.innerHTML = body;
    // The pane scrolls as one column now, so machineBody has no scrollTop of its
    // own and the wrapper inherits the reset. That reset is a no-op in Machine
    // view, where the wrapper defers to the window's own scrollport, and that is
    // deliberate: the strip is sticky there, so a tab switch already leaves the
    // block that changed starting directly under it.
    if (machineScroll) machineScroll.scrollTop = 0;
    if (view === "delta") bindCounterfactuals();
    if (optIn[lens]) bindOptIn(lens);
    // The strip sits in machineTop in Machine view and inside the body in every
    // other one, so look in both rather than in whichever was true last week.
    var scoreBtn = machineBody.querySelector(".lx-verdict-score") || (machineTop && machineTop.querySelector(".lx-verdict-score"));
    if (scoreBtn)
      scoreBtn.addEventListener("click", () => {
        selectPane(view, "readiness");
      });
    if (lens === "readiness" && view !== "delta") setTimeout(ensureReadinessSources, 0);
  }

  // ---- opt-in tabs ------------------------------------------------------
  // Five tabs aren't projections of the scan in hand: each needs a read of its
  // own, so each waits for a click. Reader costs a second fetch, by another
  // engine in another Worker. Wire costs a browser out of the 10 minutes a day
  // the whole account gets. Tools and NLWeb put a real request to somebody
  // else's server, which on an LLM-backed /ask is a model call, and Markdown
  // sends 10 for one page. Agent-ready? starts Reader by itself, because that
  // extraction is a third of its score. It never starts Wire, or opening a tab
  // would spend the day's browser budget.
  //
  // The card is all a visitor gets until the tab's script arrives, and it may
  // never arrive (offline, blocked), so it says what the tab is on its own.
  function optInTab(load: () => Promise<LensIsland>, card: { title: string; caption: string; pitch: string; tint: string; button: string; ask: string }) {
    const state: any = null; // the last run's answer
    return { card, script: lazyScript(load), state, busy: false };
  }
  const optIn: Record<string, ReturnType<typeof optInTab>> = {
    reader: optInTab(() => import("/lens-reader.js").then((m) => m.LensReader), {
      title: "Reader's guess",
      caption: "A third-party extractor's opinion of this page, from its own Worker.",
      pitch:
        "Readability (Apache-2.0, mozilla/readability) guesses which part of the document is the article and throws the rest away. " +
        "The Raw response tab is what the server actually sent. The interesting number is the gap.",
      tint: "lx-reader-intro",
      button: "lx-reader-run",
      ask: "Run the extractor",
    }),
    wire: optInTab(() => import("/lens-wire.js").then((m) => m.LensWire), {
      title: "What it costs",
      caption: "Every request the page actually makes, and who receives them.",
      pitch: "Every other lens reads the document. This one records the load: " + "each request the page fires, its bytes on the wire, and which host got it.",
      tint: "lx-wire-intro",
      button: "lx-wire-run",
      ask: "Record the load",
    }),
    tools: optInTab(() => import("/lens-tools.js").then((m) => m.LensTools), {
      title: "What it accepts",
      caption: "Reads this origin's MCP catalogue and draws a form for every tool, from the argument schema the server publishes.",
      pitch:
        "<b>An MCP tool list is an ABI.</b> A block explorer turns one into a form you can fill in, " +
        "and <code>inputSchema</code> is the same artefact under another name.",
      tint: "lx-tools-intro",
      button: "lx-tools-run",
      ask: "Read the catalogue",
    }),
    nlweb: optInTab(() => import("/lens-nlweb.js").then((m) => m.LensNlweb), {
      title: "What it answers",
      caption: "Asks this origin's /ask endpoint one real question and grades the answer against NLWeb's result contract.",
      pitch: "<b>Agent doors knocks. This walks through.</b> A door that answers 200 can still answer with nothing an agent can use.",
      tint: "lx-tools-intro",
      button: "lx-nlweb-run",
      ask: "Ask it",
    }),
    markdown: optInTab(() => import("/lens-markdown.js").then((m) => m.LensMarkdown), {
      title: "What agents get",
      caption: "Replays the Accept header seven named agent clients actually send, and reports what each one got back.",
      pitch:
        "<b>Agent doors knocks. This walks through.</b> " +
        "An origin can flip its content-type for a bare <code>text/markdown</code> and still hand the client you use HTML.",
      tint: "lx-tools-intro",
      button: "lx-md-run",
      ask: "Check it",
    }),
  };

  function optInPane(name: string) {
    const { card, script, state, busy } = optIn[name];
    if (script.mod) return script.mod.render(busy ? { pending: true } : state);
    const button = '<button class="lx-browser-run" type="button" id="' + card.button + '">' + card.ask + "</button>";
    return section(card.title, { text: "not run" }, card.caption, '<div class="' + card.tint + '">' + card.pitch + button + "</div>");
  }

  // Once the pane's HTML lands: its button, and the parts its script builds as
  // nodes because they carry a stranger's strings.
  function bindOptIn(name: string) {
    const { card, script, state } = optIn[name];
    const button = machineBody.querySelector<HTMLButtonElement>("#" + card.button);
    // NLWeb's button submits a form, so Enter in its question box asks too
    const form = button && button.form;
    (form || button)?.addEventListener(form ? "submit" : "click", (e) => {
      e.preventDefault();
      void runTab(name);
    });
    script.mod?.bind?.(machineBody, state);
  }

  // Every feature island imports lens-kit.js, which the browser would only
  // discover after parsing the island: a second round trip in series before the
  // tab can start its own request. Asking for both at once makes them parallel,
  // and the island's import then finds the module already fetched.
  function warmKit() {
    import("/lens-kit.js").catch(() => {});
  }

  // Mark the tab busy, load its script once, and run it for the scan on screen.
  // A wire trace takes long enough that a second URL mid-run is the normal case,
  // so after each wait a run whose scan has gone stops, or site A's result would
  // paint over site B's. The next scan reset every busy flag (clearScanResults)
  // and owns them now, so a stopped run leaves those alone.
  async function runTab(name: string) {
    const tab = optIn[name];
    if (tab.busy || !data) return;
    const owner = data;
    // Read the box BEFORE the pane repaints into its pending state, or the
    // visitor's question is gone by the time the request is built.
    const box = machineBody.querySelector<HTMLInputElement>("#lx-nlweb-q");
    if (box) nlwebQuery = box.value.trim().slice(0, 200) || nlwebQuery;
    const asked = nlwebQuery;
    tab.busy = true;
    renderMachine();
    if (!tab.script.mod) {
      warmKit();
      await tab.script.ask();
      if (data !== owner) return;
    }
    if (tab.script.mod) {
      const state = await tab.script.mod.run(owner.finalUrl || owner.url, asked);
      if (data !== owner) return;
      // lens_run_tab can write a new question mid-flight, and its own run does
      // nothing while this one is busy. An answer to the old question must not
      // be labelled with the new one, so ask again.
      if (name === "nlweb" && asked !== nlwebQuery) {
        tab.busy = false;
        return runTab(name);
      }
      tab.state = state;
    }
    tab.busy = false;
    renderMachine();
  }

  function runCloudflareScore() {
    if (cloudflareBusy || !data) return;
    const owner = data;
    var targetUrl = data.finalUrl || data.url;
    cloudflareBusy = true;
    renderMachine();
    fetch("/lens/fetch?mode=cloudflare&url=" + encodeURIComponent(targetUrl))
      .then((response) => {
        return response.json();
      })
      .then((json) => {
        if (data !== owner) return;
        cloudflareBusy = false;
        cloudflareData = json && json.ok ? json : { available: false, error: (json && json.error) || "Cloudflare's scanner is unavailable." };
        renderMachine();
      })
      .catch(() => {
        if (data !== owner) return;
        cloudflareBusy = false;
        cloudflareData = { available: false, error: "Cloudflare's scanner is unavailable." };
        renderMachine();
      });
  }

  function ensureReadinessSources() {
    if (!data || lens !== "readiness" || view === "delta") return;
    if (!cloudflareBusy && !cloudflareData) runCloudflareScore();
    if (!optIn.reader.busy && !optIn.reader.state && !optIn.reader.script.failed) void runTab("reader");
  }

  function lensAnatomy() {
    var a = data.anatomy,
      out = "";
    var summary = {
      status: data.status,
      "content-type": data.contentType || "(none)",
      size: bytes(a ? a.rawBytes : 0) + (data.truncated ? " (capped)" : ""),
      words: a ? a.wordCount : 0,
      "img alt coverage": a ? (a.imgTotal ? a.imgTotal - a.imgNoAlt + " / " + a.imgTotal + " have alt text" : "no images") : "?",
    };
    // Compare's machine pane is ~310px wide, and this lens is now its DEFAULT:
    // render the observation compactly (the response, the price, the scraper's
    // first slice) and leave the full headers + 80KB source to the full-width
    // Machine segment, same tab.
    if (view === "both") {
      var c = data.cost && data.cost.tiers && data.cost.tiers[0];
      var rate = (data.cost && data.cost.rates && data.cost.rates[0]) || { usdPerMtok: 3 };
      if (c) summary["model read"] = "~" + fmtTok(c.tokens) + " tok · " + fmtUsd((c.tokens / 1e6) * rate.usdPerMtok);
      out += section(
        "What the bot received",
        { text: data.status + " " + httpText(data.status), kind: data.status >= 200 && data.status < 400 ? "ok" : "warn" },
        "The response before any browser touched it.",
        kvTable(summary),
      );
      var md = (data.ai && data.ai.markdown) || "";
      if (md) {
        out += section(
          "The scraper's diet",
          { text: bytes(md.length) },
          "The first slice of the markdown a basic LLM scraper ingests.",
          pre(md.slice(0, 1400) + (md.length > 1400 ? "\n\n[… " + bytes(md.length) + " total]" : ""), true),
        );
      } else if (a && a.rawHtml) {
        out += section(
          "Raw body, first slice",
          { text: bytes(a.rawBytes) },
          "Served as-is; already machine-shaped.",
          pre(a.rawHtml.slice(0, 1400) + (a.rawBytes > 1400 ? "\n\n[… " + bytes(a.rawBytes) + " total]" : ""), true),
        );
      }
      out += '<div class="lx-cap">Headers and the full raw source: the Machine segment, same tab, full width.</div>';
      return out;
    }
    out += section("Response", null, "What the server actually sent back, before a browser touched it.", kvTable(summary));
    out += section(
      "HTTP headers",
      { text: Object.keys(data.headers || {}).length + " headers" },
      "The envelope metadata: caching, content type, security, crawler hints.",
      kvTable(data.headers || {}),
    );
    if (a && a.rawHtml) {
      out += section(
        "Raw HTML source",
        { text: bytes(a.rawBytes) },
        "",
        pre(a.rawHtml + (a.rawBytes > a.rawHtml.length ? "\n\n[... truncated, " + bytes(a.rawBytes) + " total]" : "")),
      );
    }
    return out;
  }

  // ---- status bar -------------------------------------------------------
  function renderStatus(page = data) {
    if (vsMode) return;
    var parts: string[] = [];
    parts.push("<span><b>" + page.status + "</b> " + esc(httpText(page.status)) + "</span>");
    parts.push("<span>" + esc(view === "both" ? "Compare" : view.charAt(0).toUpperCase() + view.slice(1)) + "</span>");
    parts.push("<span>" + esc(page.contentType || "?") + "</span>");
    if (page.anatomy) parts.push("<span>" + bytes(page.anatomy.rawBytes) + "</span>");
    if (page.cost && page.cost.tiers && page.cost.tiers.length) parts.push("<span>~" + fmtTok(page.cost.tiers[0].tokens) + " tok</span>");
    parts.push("<span>" + page.elapsedMs + " ms</span>");
    if (page.redirected) parts.push("<span>&rarr; " + esc(page.finalUrl) + "</span>");
    if (browserData) parts.push("<span>Browser Run: " + (browserData.fromCache ? "cached" : "fresh") + "</span>");
    parts.push('<span style="margin-left:auto">fetched as ' + esc(page.fetchedBy) + "</span>");
    statusBar.innerHTML = parts.join("");
  }

  // Keep the lens tabs useful before the first fetch. A selected tab should
  // change the evidence pane immediately, even when there is no origin data
  // to inspect yet; the scan then replaces this primer with observed output.
  function renderIdleLens() {
    if (activeScan) return;
    var primers = {
      readiness: {
        note: "Three opinions, kept separate until the arithmetic: standards, observed access, and recovered content.",
        rows: [
          "Cloudflare's independent Agent Readiness level",
          "Lens field evidence from an identified fetch and six named bot samples",
          "Lens's transparent content-recovery checks over Readability output",
        ],
      },
      anatomy: {
        note: "The response surface a machine can read without interpreting the page.",
        rows: ["status, content type, and payload size", "headings, links, images, and readable text", "headers and accessibility clues"],
      },
      reader: {
        note: "What a reader-mode extractor thinks this page is, and how much of it that costs.",
        rows: [
          "Readability's extraction, from its own Worker",
          "the gap: words as served against words kept",
          "control labels that survived, which read as prose to an agent",
        ],
      },
      wire: {
        note: "Every request the page makes, and how much of the weight belongs to somebody else.",
        rows: ["the third-party share of transfer bytes", "every host that received a request", "the load in order, recorded over CDP"],
      },
      structured: {
        note: "The entities and relationships a parser can lift from the markup.",
        // "RDFa, microdata" rather than "Microdata, RDFa": glossify matches
        // case-SENSITIVELY on purpose (it is what keeps Cloudflare's "Agent
        // Readiness" from being wrapped as the generic "agent"), so a lowercase
        // label sitting first in a row silently loses its definition while its
        // siblings keep theirs. Put the capitalized spellings first.
        rows: ["JSON-LD and Schema.org entities", "RDFa, microdata, and microformats", "Open Graph and Twitter preview fields"],
      },
      ai: {
        note: "The compact representation and crawler signals available to a model.",
        rows: ["best-effort Markdown rendering", "robots and AI-specific directives", "token cost and a cleaner alternate surface"],
      },
      terms: {
        note: "What a site asks of crawlers, what it enforces, and whether access is priced.",
        rows: ["per-bot robots.txt verdicts", "Content-Signal and TDM reservations", "the observed AadharshBot fetch and any wall"],
      },
      discovery: {
        note: "The doors an agent can find before it has to drive the human page.",
        rows: ["robots.txt, sitemap.xml, and llms.txt", "feeds and API/action descriptions", "MCP, NLWeb, WebMCP, and agent-card hints"],
      },
      tools: {
        note: "The MCP tools this origin lists, read and never called.",
        rows: ["each tool's name and inputSchema", "a form built from that schema", "the JSON-RPC call an agent would send"],
      },
      nlweb: {
        note: "One real question to the origin's NLWeb /ask door, graded against NLWeb's result contract.",
        rows: ["the answer the door sends back", "whether its results are ones an agent can use", "a door that answers 200 with nothing usable"],
      },
      markdown: {
        note: "The Accept header seven named agent clients send, replayed, and what each one got back.",
        rows: ["who gets Markdown and who gets HTML", "a bare text/markdown request against real clients' headers", "the content type each reply claims"],
      },
    };
    var p = primers[lens] || primers.anatomy;
    // No scan, no verdict: the slot above the tabs must not outlive its data.
    if (machineTop) machineTop.innerHTML = "";
    machineBody.innerHTML =
      '<div class="lx-idle-lens"><div class="lx-idle-kicker">Selected machine lens</div>' +
      // The primer is the FIRST prose a cold visitor reads on a tab, and it was
      // the one author-written surface still shipping bare: "the entities and
      // relationships a parser can lift from the markup" is three unexplained
      // terms in eleven words. Same rule as section() captions, which is that
      // our own sentences carry their own definitions.
      "<h3>" +
      esc(LENS_LABEL[lens] || LENS_LABEL.anatomy) +
      "</h3><p>" +
      glossify(esc(p.note)) +
      "</p><ul>" +
      p.rows
        .map((row) => {
          return "<li>" + glossify(esc(row)) + "</li>";
        })
        .join("") +
      '</ul><div class="lx-idle-cta">Choose an example above or paste a URL, then press <b>Go</b> to replace this primer with observed evidence.</div></div>';
  }

  function httpText(s) {
    if (s >= 200 && s < 300) return "OK";
    if (s >= 300 && s < 400) return "redirect";
    if (s === 402) return "Payment Required";
    if (s === 404) return "Not Found";
    if (s >= 400 && s < 500) return "client error";
    if (s >= 500) return "server error";
    return "";
  }

  // ---- controls ---------------------------------------------------------
  // The Delta seg's amber switch count. Delta is the one stateful view, so its
  // segment shows how many counterfactuals are currently flipped on — the state
  // survives view switches and would otherwise be invisible from outside Delta.
  function updateDeltaCount() {
    var el = document.getElementById("lx-delta-n");
    if (!el) return;
    var n = activeSwitches().length;
    el.textContent = n ? String(n) : "";
  }

  function updateModeUi() {
    if (modeNote) modeNote.textContent = MODE_NOTE[view] || MODE_NOTE.both;
    // Keep the toolbar's view-class current to match the SSR class. The lens
    // tabs live inside the Machine pane now, so no CSS hangs off this beyond
    // the class itself staying truthful.
    if (toolbar) toolbar.className = "lx-toolbar is-" + view;
    [].forEach.call(document.querySelectorAll(".lx-seg"), (b) => {
      var active = b.getAttribute("data-view") === view;
      b.classList.toggle("is-on", active);
      b.setAttribute("aria-checked", active ? "true" : "false");
    });
    updateDeltaCount();
    if (humanH && !humanPage) {
      humanH.innerHTML = view === "delta" ? "Human view &middot; baseline" : "Human view &middot; the live page";
    }
    if (machineH && !data) {
      machineH.innerHTML = view === "delta" ? "Delta view &middot; What changes" : "Machine view";
    }
  }

  // A script that failed to load stays failed across renders, because its own
  // redraw would otherwise ask again forever. Picking a view or tab retries.
  function retryFailedIslands() {
    panels.failed = readinessView.failed = deltaLab.failed = optIn.reader.script.failed = false;
  }

  // Commit a view and tab together. A tab click from Delta changes both
  // and must create only one history entry and one machine-pane render.
  function selectPane(nextView: string, nextLens: string, writeHistory = true) {
    retryFailedIslands();
    const updateView = !writeHistory || nextView !== view;
    view = views.includes(nextView) ? nextView : "both";
    lens = lenses.includes(nextLens) ? nextLens : "anatomy";
    if (writeHistory) syncUrl(true);
    tabButtons.forEach((button) => {
      const active = button.dataset.lens === lens;
      button.classList.toggle("is-on", active);
      button.setAttribute("aria-selected", String(active));
    });
    if (updateView) {
      try {
        localStorage.setItem("lx-mode", view);
      } catch {
        // A blocked storage write leaves the selection local to this visit.
      }
      panes.className = "lx-panes is-" + view;
      updateModeUi();
      renderBrowser();
      if (humanPage) renderStatus(humanPage);
    }
    syncRoving();
    if (data) renderMachine();
    else renderIdleLens();
  }

  form.addEventListener("submit", (e) => {
    e.preventDefault();
    // A visible, filled vs row turns Go into a head-to-head; otherwise Go
    // scans one site, exactly as before the row existed.
    var second = vsRow && !vsRow.classList.contains("lx-off") && vsInput ? vsInput.value.trim() : "";
    if (second && urlInput.value.trim()) runVs(urlInput.value, second);
    else run(urlInput.value);
  });
  [].forEach.call(document.querySelectorAll(".lx-chip"), (c) => {
    c.addEventListener("click", (event: MouseEvent) => {
      if (c.tagName === "A" && (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey)) return;
      var pair = c.getAttribute("data-vs-pair");
      if (pair && pair.indexOf("|") > 0) {
        event.preventDefault();
        runVs(pair.split("|")[0], pair.split("|")[1]);
        return;
      }
      if (c.getAttribute("data-url")) {
        event.preventDefault();
        run(c.getAttribute("data-url"));
      }
    });
  });
  if (vsToggle) {
    var toggle = vsToggle;
    toggle.addEventListener("click", () => {
      if (!vsRow) return;
      var hidden = vsRow.classList.toggle("lx-off");
      toggle.setAttribute("aria-expanded", hidden ? "false" : "true");
      if (!hidden && vsInput) vsInput.focus();
    });
  }
  if (vsCloseBtn)
    vsCloseBtn.addEventListener("click", () => {
      exitVs(true);
    });
  [].forEach.call(document.querySelectorAll(".lx-seg"), (b) => {
    b.addEventListener("click", () => {
      selectPane(b.getAttribute("data-view"), lens);
    });
  });
  tabButtons.forEach((button) => {
    button.addEventListener("click", () => selectPane(view === "delta" ? "both" : view, button.dataset.lens || "anatomy"));
  });

  // Arrow keys, Home and End move through the view radios and the lens tabs, the
  // keyboard model ARIA gives a radiogroup and a tablist: only the selected item
  // sits in the Tab order, and moving selects. A move clicks the next item, so it
  // takes exactly the path a pointer would (Delta's lens rule, history writes).
  // Wired here, after hydration, so a page whose script never runs keeps every
  // button reachable by Tab.
  function syncRoving() {
    [].forEach.call(document.querySelectorAll(".lx-seg, .lx-tab"), (b) => {
      b.setAttribute("tabindex", b.classList.contains("is-on") ? "0" : "-1");
    });
  }
  function arrowKeys(selector) {
    return (e) => {
      var items = Array.from(document.querySelectorAll<HTMLElement>(selector)).filter((b) => b.getClientRects().length > 0);
      var active = document.activeElement;
      var i = active instanceof HTMLElement ? items.indexOf(active) : -1;
      if (i < 0) return;
      var n = items.length;
      var k = e.key;
      var next =
        k === "ArrowRight" || k === "ArrowDown"
          ? (i + 1) % n
          : k === "ArrowLeft" || k === "ArrowUp"
            ? (i - 1 + n) % n
            : k === "Home"
              ? 0
              : k === "End"
                ? n - 1
                : -1;
      if (next < 0) return;
      e.preventDefault();
      items[next].click();
      items[next].focus();
    };
  }
  var viewGroup = document.querySelector(".lx-view");
  if (viewGroup) viewGroup.addEventListener("keydown", arrowKeys(".lx-seg"));
  var lensGroup = document.querySelector(".lx-lenses");
  if (lensGroup) lensGroup.addEventListener("keydown", arrowKeys(".lx-tab"));

  // Hide broken OG preview images without inline onerror attributes (CSP).
  if (machineBody) {
    machineBody.addEventListener(
      "error",
      (e) => {
        var t = e.target;
        if (t instanceof HTMLElement && t.matches(".lx-ogcard img")) t.style.display = "none";
      },
      true,
    );
  }

  // Fallback modal openers where Invoker Commands (commandfor="...") are not yet
  // supported; closing is handled natively by <form method="dialog"> everywhere.
  var abtDialog = document.querySelector<HTMLDialogElement>("#lx-abt-dialog");
  if (!("commandForElement" in HTMLButtonElement.prototype)) {
    [].forEach.call(document.querySelectorAll("[data-sow-open]"), (b) => {
      b.addEventListener("click", openStateWeb);
    });
    [].forEach.call(document.querySelectorAll("[data-abt-open]"), (b) => {
      b.addEventListener("click", () => {
        if (abtDialog && !abtDialog.open && abtDialog.showModal) {
          try {
            abtDialog.showModal();
          } catch (e) {
            // showModal throws on a dialog that's already open or detached; the click then does nothing.
          }
        }
      });
    });
  }

  // Light dismiss for both dialogs where closedby="any" is missing (Safari, per
  // Modern Web Guidance's dialog guide, 2026-11-14). It runs only there: an
  // unguarded click listener closed the dialog in Chrome when a text selection
  // dragged out onto the backdrop, because that click lands on the <dialog>.
  // Press and release must both fall outside the box for the same reason.
  if (!("closedBy" in HTMLDialogElement.prototype)) {
    var outside = (e: PointerEvent, d: HTMLDialogElement) => {
      var r = d.getBoundingClientRect();
      return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
    };
    [].forEach.call(document.querySelectorAll('dialog[closedby="any"]'), (d: HTMLDialogElement) => {
      var pressedOutside = false;
      d.addEventListener("pointerdown", (e) => {
        pressedOutside = outside(e, d);
      });
      d.addEventListener("pointerup", (e) => {
        if (pressedOutside && outside(e, d)) d.close();
      });
    });
  }
  [].forEach.call(document.querySelectorAll(".lx-goto"), (b) => {
    b.addEventListener("click", () => {
      if (abtDialog && abtDialog.open) abtDialog.close();
      var toLens = b.getAttribute("data-goto-lens");
      var toView = b.getAttribute("data-goto-view");
      if (toLens) {
        selectPane(view === "machine" ? view : "both", toLens);
      } else if (toView) {
        selectPane(toView, lens);
      }
    });
  });

  var urlState = readUrlState();
  try {
    var savedView = localStorage.getItem("lx-mode");
    if (savedView && views.includes(savedView)) view = savedView;
  } catch (e) {
    // Storage throws in private mode and when blocked; the view keeps its default.
  }
  if (urlState.view !== "both") view = urlState.view;
  if (urlState.lens !== "anatomy") lens = urlState.lens;
  counterfactuals = urlState.counterfactuals;
  selectPane(view, lens, false);

  window.addEventListener("popstate", () => {
    var state = readUrlState();
    view = state.view;
    lens = state.lens;
    counterfactuals = state.counterfactuals;
    // head-to-head first: a vs URL re-runs the comparison; leaving one restores
    // the single-scan chrome before the normal view/lens handling below.
    if (state.url && state.vs) {
      runVs(state.url, state.vs, false);
      return;
    }
    if (vsMode) exitVs(false);
    if (state.url && state.url !== (activeScan?.url || data?.url || data?.finalUrl)) {
      run(state.url);
      return;
    }
    if (!state.url && (data || activeScan)) {
      urlInput.value = "";
      data = null;
      clearScanResults();
      // the same idle text the server renders (renderLensShell), so Back to a
      // bare /lens reads exactly like arriving at one
      humanBody.innerHTML =
        '<div class="lx-empty">Paste any URL above.<span>You get the page a person sees, the raw file a machine gets instead, and what that difference costs.</span></div>';
      statusBar.innerHTML = "<span>Idle. Nothing is fetched until you ask, and then just once, server-side, with no logging.</span>";
    }
    selectPane(view, lens, false);
  });

  // deep link: /lens?url=… autoruns. Speculation safety: an autorun fires a
  // third-party crawl, so a PRERENDERED copy of this page (omnibox prediction,
  // link hover) must hold fire until the visit is real (prerenderingchange).
  try {
    var qp = new URLSearchParams(location.search).get("url");
    if (urlState.vs && urlState.url) {
      // A shared ?url=&vs= link: the server already ran the comparison and
      // rendered it (the no-JS floor). Adopt the mode; don't re-spend the
      // 4/min compare budget re-fetching what is already on screen.
      setVsChrome(true);
    } else if (initialData) {
      urlInput.value = qp || initialData.finalUrl || initialData.url || "";
      if (initialData.ok) {
        publishScan(initialData);
      } else {
        showError(initialData);
      }
    } else if (qp) {
      if ("prerendering" in document && document.prerendering) {
        document.addEventListener(
          "prerenderingchange",
          () => {
            run(qp);
          },
          { once: true },
        );
      } else {
        run(qp);
      }
    }
  } catch (e) {
    // A deep link that fails to start leaves the empty form, which still works by hand.
  }

  // Fetch the 4 view modules into the HTTP cache once the browser is idle, so
  // the first switch to a non-default view skips a round trip (43.7 ms per
  // module at a 40 ms RTT, measured 2026-12-17). fetch() leaves the module map
  // alone: Chrome caches a failed import() for the page (horizon import-retry),
  // so a dropped prefetch must not stand in for the on-demand import. Each URL
  // stays a literal fetch("/x.js") because the build rewrites that exact shape
  // to the hashed /a/ name (fetch loader, tools/lib/client-assets.ts).
  function prefetchViewModules() {
    var connection = (navigator as Navigator & { connection?: { saveData?: boolean } }).connection;
    if (connection && connection.saveData) return;
    for (var pending of [fetch("/lens-panels.js"), fetch("/lens-readiness.js"), fetch("/lens-delta.js"), fetch("/lens-vs.js")]) pending.catch(() => {});
  }
  if ("requestIdleCallback" in window) requestIdleCallback(prefetchViewModules, { timeout: 3000 });
  else setTimeout(prefetchViewModules, 1000);

  // ---- WebMCP: the handlers that need THIS WINDOW -----------------------
  //
  // lens-webmcp.js publishes the six definitions before interaction, without
  // hydrating this 80+ KiB client. lens-boot.js hands the registrar module to
  // connectWebMcp() once this module loads, keeping non-WebMCP browsers from
  // fetching lens-webmcp.js at all. The registrar owns discovery, schemas and
  // safety; this closure owns `data`, `view`, `lens`, `vsData` and the
  // counterfactual switches. /mcp remains the private, server-side path.

  function wmOk(obj) {
    return { content: [{ type: "text", text: JSON.stringify(obj, null, 1) }], structuredContent: obj };
  }
  function wmErr(message) {
    return { content: [{ type: "text", text: message }], isError: true };
  }

  // Poll rather than refactor. run(), runVs() and runTab() are fire-and-forget by
  // design (each repaints as it goes and owns its own staleness guard), and
  // threading a promise back out of them to satisfy a caller would put the tool
  // layer inside code paths a visitor's click shares. A busy flag they already
  // maintain is the cheaper seam.
  function wmSettle(isBusy, limitMs) {
    return new Promise((resolve, reject) => {
      var started = Date.now();
      (function poll() {
        if (!isBusy()) return resolve(null);
        if (Date.now() - started > limitMs) return reject(new Error("Timed out after " + Math.round(limitMs / 1000) + "s; the pane is still working."));
        setTimeout(poll, 120);
      })();
    });
  }

  function wmScreen() {
    var field = data && data.readiness && data.readiness.field;
    return {
      scanned: data ? data.finalUrl || data.url || null : null,
      httpStatus: data && data.status != null ? data.status : null,
      contentType: data ? data.contentType || null : null,
      pane: view,
      machineTab: lens,
      machineTabAnswers: LENS_LABEL[lens] || lens,
      agentReadyScore: field && field.overall != null ? field.overall : null,
      comparing: vsMode ? { left: urlInput.value || null, right: vsInput ? vsInput.value : null, loaded: !!vsData } : null,
      deltaSwitchesOn: activeSwitches(),
      // Which opt-in panes actually hold a result. An agent that skips this asks
      // for a reading the person has not paid for yet.
      tabsWithData: {
        ...Object.fromEntries(Object.entries(optIn).map(([name, tab]) => [name, !!tab.state])),
        browser: !!browserData,
        cloudflare: !!cloudflareData,
      },
      busy: !!activeScan || !!comparison,
    };
  }

  connectWebMcpImpl = (wmBridge) => {
    var WM_VIEWS = wmBridge.views;
    var WM_SWITCHES = wmBridge.switches;
    wmBridge.installHandlers({
      lens_scan: (args) => {
        var url = String((args && args.url) || "").trim();
        if (!url) return wmErr("A url is required.");
        if (activeScan || comparison) return wmErr("The Lens window is already fetching. Call lens_read_screen to see what it is doing.");
        const scan = run(url);
        if (!scan) return wmErr("Lens refused that URL. It has to be an absolute http(s) address.");
        return wmSettle(() => {
          return activeScan === scan;
        }, 60000).then(() => {
          if (scan.controller.signal.aborted || !data) {
            return wmErr("The scan did not complete. Lens reported: " + (statusBar.textContent || "no reason given").replace(/\s+/g, " ").trim());
          }
          return wmOk(wmScreen());
        });
      },
      lens_compare_onscreen: (args) => {
        var left = String((args && args.left) || "").trim();
        var right = String((args && args.right) || "").trim();
        if (!left || !right) return wmErr("Both left and right are required.");
        if (activeScan || comparison) return wmErr("The Lens window is already fetching.");
        const pending = runVs(left, right);
        if (!pending) return wmErr("Lens refused that pair. Both have to be absolute http(s) addresses.");
        return wmSettle(() => {
          return comparison === pending;
        }, 60000).then(() => {
          if (pending.signal.aborted || !vsData || !vsData.ok) {
            return wmErr(
              "The comparison did not complete. Lens reported: " +
                ((vsData && vsData.error) || statusBar.textContent || "no reason given").replace(/\s+/g, " ").trim(),
            );
          }
          return wmOk({ screen: wmScreen(), comparison: vsData });
        });
      },
      lens_show: (args) => {
        var pane = args && args.pane ? String(args.pane) : "";
        var tab = args && args.tab ? String(args.tab) : "";
        if (!pane && !tab) return wmErr("Give a pane, a tab, or both.");
        if (pane && WM_VIEWS.indexOf(pane) < 0) return wmErr("Unknown pane " + pane + ". Try one of: " + WM_VIEWS.join(", ") + ".");
        if (tab && lenses.indexOf(tab) < 0) return wmErr("Unknown tab " + tab + ". Try one of: " + lenses.join(", ") + ".");
        selectPane(pane || (view === "delta" ? "both" : view), tab || lens);
        return wmOk(wmScreen());
      },
      lens_run_tab: (args) => {
        var tab = String((args && args.tab) || "");
        if (!Object.hasOwn(optIn, tab)) return wmErr("Unknown tab " + tab + ". Try one of: " + Object.keys(optIn).join(", ") + ".");
        if (!data) return wmErr("Nothing is on screen yet. Call lens_scan first.");
        if (tab === "nlweb" && args && args.query) {
          // runTab re-reads the visible box and lets it win, so setting the
          // closure variable alone would be silently overwritten by whatever
          // the person last typed. Write both, and let the box win if it holds
          // something a human put there.
          nlwebQuery = String(args.query).slice(0, 200);
          var box = machineBody.querySelector<HTMLInputElement>("#lx-nlweb-q");
          if (box) box.value = nlwebQuery;
        }
        selectPane(view, tab);
        void runTab(tab);
        return wmSettle(() => optIn[tab].busy, 90000).then(() => {
          var got = optIn[tab].state;
          if (!got)
            return wmErr("The " + tab + " pane came back empty. Lens reported: " + (statusBar.textContent || "no reason given").replace(/\s+/g, " ").trim());
          return wmOk({ screen: wmScreen(), tab: tab, result: got });
        });
      },
      lens_read_screen: () => {
        return wmOk(wmScreen());
      },
      lens_delta: (args) => {
        var key = String((args && args["switch"]) || "");
        if (WM_SWITCHES.indexOf(key) < 0 || !Object.prototype.hasOwnProperty.call(counterfactuals, key)) {
          return wmErr("Unknown switch " + key + ". Try one of: " + WM_SWITCHES.join(", ") + ".");
        }
        if (!data) return wmErr("Nothing is on screen yet. Call lens_scan first.");
        var on = args ? args.on : undefined;
        counterfactuals[key] = on === true || on === false ? on : !counterfactuals[key];
        syncUrl(true);
        renderMachine();
        return wmOk(wmScreen());
      },
    });
  };
})();
