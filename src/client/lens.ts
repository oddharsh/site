// lens.js — client behavior for /lens ("The Other Web").
//
// Calls the server-side /lens/fetch engine (CORS blocks the browser from
// fetching arbitrary origins itself), then renders the result through eleven
// machine "lenses" (LENS_LABEL below has them all), next to a plain human read
// and an opt-in Browser Run render. Five lenses (Reader, Wire, Tools, NLWeb,
// Markdown) load their own island on first use. No deps. Deferred, short-cached
// with SWR.
(() => {
  "use strict";

  // The local parse layer. Client scripts here have no shared module graph, so
  // they cannot import _worker.js/lib/parse.js; redeclaring a couple of
  // coercions is the same trade these files already make for esc().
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

  var urlInput = document.getElementById("lx-url") as HTMLInputElement;
  var panes = document.getElementById("lx-panes") as HTMLElement;
  var humanBody = document.getElementById("lx-human-body") as HTMLElement;
  var machineBody = document.getElementById("lx-machine-body") as HTMLElement;
  var machineTop = document.getElementById("lx-machine-top") as HTMLElement;
  // The machine pane's single scroller, wrapping the static block, the tab
  // strip and the lens report. Null on any older cached shell, which every use
  // guards for.
  var machineScroll = document.getElementById("lx-machine-scroll");
  var browserBody = document.getElementById("lx-browser-body") as HTMLElement;
  var machineH = document.getElementById("lx-machine-h") as HTMLElement;
  var humanH = document.getElementById("lx-human-h") as HTMLElement;
  var modeNote = document.getElementById("lx-mode-note") as HTMLElement;
  var statusBar = document.getElementById("lx-status") as HTMLElement;
  var toolbar = document.getElementById("lx-toolbar") as HTMLElement;
  var vsRow = document.getElementById("lx-addr-vs") as HTMLElement;
  var vsInput = document.getElementById("lx-url-vs") as HTMLInputElement;
  var vsToggle = document.getElementById("lx-vs-toggle") as HTMLElement;
  var vsCloseBtn = document.getElementById("lx-vs-close") as HTMLElement;
  var vsSection = document.getElementById("lx-vs") as HTMLElement;

  var data: any = null; // last successful HTTP envelope

  var browserData: any = null; // last opt-in Browser Run snapshot
  // The post-interaction snapshot lives BESIDE the plain one, never on top of
  // it: overwriting browserData would destroy the "before" half of the only
  // comparison this feature exists to make.

  var browserRecipeData: any = null;
  var view = "both"; // both | human | machine | browser | delta
  var lens = "anatomy"; // default = the raw observation; must match lensState() in _worker.js/lens.js
  var counterfactuals = { markdown: false, semantic: false, contract: false, authority: false, receipt: false, dictionary: false, ech: false };
  var busy = false;
  var browserBusy = false;
  var vsMode = false; // head-to-head: #lx-vs shown, single-scan chrome .lx-off
  var vsBusy = false;

  var vsData: any = null; // last head-to-head payload, so a WebMCP caller can read what is on screen

  var lastShotUrl: any = null; // the live snapshot object URL, revoked before the next mint / on decode

  // Must match LENS_TAB_LABELS in src/worker/lens.ts: the tab labels are
  // phrased as the question each lens answers, so the tab row reads as a menu.
  var LENS_LABEL = {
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

  var readerData: any = null; // last /lens/read extraction, null until asked for
  var readerBusy = false;

  var wireData: any = null; // last /lens/wire trace, null until asked for
  var wireBusy = false;

  var toolsData: any = null; // last /lens/tools catalogue, null until asked for
  var toolsBusy = false;

  var nlwebData: any = null; // last /lens/nlweb answer, null until asked for
  var nlwebBusy = false;
  var nlwebQuery = ""; // the visitor's question, kept across re-renders

  var markdownData: any = null; // last /lens/markdown replay, null until asked for
  var markdownBusy = false;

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
      return JSON.parse(document.getElementById("lx-glossary").textContent);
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
        if (!m) continue;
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
  if (!(window.matchMedia && (matchMedia("(hover: none)").matches || matchMedia("(pointer: coarse)").matches))) {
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
            var g = GLOSS[t.getAttribute("data-t")];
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

  // "Who actually reads this" — the mid-2026 consumption reality behind each
  // readiness surface, so the rubric reads as a market map, not a compliance
  // checklist. Publication is not consumption; that gap is the argument.
  var CONSUMPTION = {
    markdownNegotiation: "Read mostly by coding agents; answer engines still scrape HTML.",
    robotsTxtAiRules: "Honored by the major AI crawlers that identify themselves.",
    contentSignals: "~3.8M domains publish it; Google says it changes nothing.",
    webBotAuth: "Required for pay-per-crawl; almost no verifiers exist yet.",
    dnsAid: "A 2026 Linux Foundation proposal; near-zero deployment.",
    mcpServerCard: "MCP is the one surface here with a real consumer ecosystem.",
    a2aAgentCard: "A2A discovery is early: 50+ orgs, nowhere near MCP's scale.",
    apiCatalog: "An IETF linkset standard; discovery clients stay thin.",
    llmsTxt: "~6% of top sites publish it; Google won't read it.",
  };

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

  function readUrlState() {
    var p = new URLSearchParams(location.search);
    var views = ["both", "human", "machine", "browser", "delta"];
    // DERIVED from LENS_LABEL rather than listed again. This was a hand-written
    // array of six and the tab strip had grown to eight, so `?lens=reader` and
    // `?lens=wire` silently fell back to Raw response — a deep link that looks
    // like it worked, on the tabs most worth linking to. The label map is the
    // client's own source of truth for which lenses exist, so reading its keys
    // is the one spelling that cannot fall behind the strip again.
    var lenses = Object.keys(LENS_LABEL);
    // Seed every key false, then flip the ones named in ?cf=. Both callers REPLACE
    // `counterfactuals` with this object, and the toggle handler guards on
    // hasOwnProperty — so returning only the keys ?cf= mentioned (i.e. none, on a
    // normal visit) left every Delta switch dead and the Readiness projection
    // banner permanently empty. The seed doubles as the allowlist.
    var cf = { markdown: false, semantic: false, contract: false, authority: false, receipt: false, dictionary: false, ech: false };
    (p.get("cf") || "").split(",").forEach((key) => {
      if (Object.prototype.hasOwnProperty.call(cf, key)) cf[key] = true;
    });
    return {
      url: p.get("url") || "",
      vs: p.get("vs") || "",
      view: views.indexOf(p.get("view")) >= 0 ? p.get("view") : "both",
      lens: lenses.indexOf(p.get("lens")) >= 0 ? p.get("lens") : "anatomy",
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
      var cf = Object.keys(counterfactuals).filter((key) => {
        return counterfactuals[key];
      });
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
    var d = document.getElementById("lx-sow-dialog") as HTMLDialogElement;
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
    browserData = null;
    browserRecipeData = null;
    readerData = null;
    cloudflareData = null;
    wireData = null;
    toolsData = null;
    nlwebData = null;
    markdownData = null;
    browserBusy = false;
    readerBusy = false;
    cloudflareBusy = false;
    wireBusy = false;
    toolsBusy = false;
    nlwebBusy = false;
    markdownBusy = false;
  }

  function showError(j) {
    var msg = (j && j.error) || "Something went wrong.";
    data = null;
    clearScanResults();
    machineBody.innerHTML = '<div class="lx-empty">' + esc(msg) + "</div>";
    if (machineTop) machineTop.innerHTML = "";
    humanBody.innerHTML = '<div class="lx-empty">No page to show.</div>';
    renderBrowser();
    statusBar.innerHTML = '<span class="err">Failed:</span> <span>' + esc(msg) + "</span>";
  }

  // ---- networking -------------------------------------------------------
  function run(url) {
    if (busy) return;
    url = (url || "").trim();
    if (!url) {
      urlInput.focus();
      return;
    }
    if (vsMode) exitVs(false); // a single scan replaces the head-to-head
    busy = true;
    clearScanResults();
    urlInput.value = url;
    // A new site is a fresh page: don't carry the last scan's Delta switches onto
    // it (a markdown/contract simulation from site A silently misrepresenting site
    // B). Only reset when we already hold data for a *different* URL, so a shared
    // /lens?url=X&cf=… deep link still lands with its switches intact on first load.
    if (data && (data.finalUrl || data.url) !== url) {
      counterfactuals = { markdown: false, semantic: false, contract: false, authority: false, receipt: false, dictionary: false, ech: false };
      updateDeltaCount();
    }
    // reflect the scanned URL in the address bar so every scan is a shareable link.
    // replaceState (not pushState): no reload, and repeated scans don't spam the
    // history stack, so Back still leaves /lens cleanly. Pairs with the ?url= autorun
    // at the bottom: open or share /lens?url=<site> and it re-runs the same scan.
    syncUrl(false);
    humanBody.innerHTML = '<div class="lx-spin">Fetching as AadharshBot&hellip;</div>';
    machineBody.innerHTML = '<div class="lx-spin">Reading the markup&hellip;</div>';
    renderBrowser();
    statusBar.innerHTML = "<span>Fetching <b>" + esc(url) + "</b> server-side&hellip;</span>";

    // /lens/fetch is the engine's one browser-facing contract: JSON in, rendered here.
    // There was briefly a /lens/fragment twin that wrapped the same payload in
    // server-rendered HTML, but this client has to render every pane itself anyway
    // (switching lenses and toggling Delta counterfactuals can't round-trip, and
    // renderMachine() is what binds the toggle handlers), so the fragment's markup was
    // injected and then overwritten in this same synchronous block, never once painted.
    // The server-side pane renderers it used live on: renderLensShell still SSRs them
    // for the no-JS path at /lens?url=, and this client hydrates from #lx-initial-data.
    // ── two passes, because the two halves cost wildly different amounts ──
    // A production trace put the scan at 685ms, of which the origin-level
    // fan-out was 656 and the page fetch was 29. The page's own bytes are all
    // the Human pane and the status bar ever needed, so they no longer wait
    // behind twenty-six well-known probes.
    //
    // Pass 1 asks for `phases=page` (one subrequest) and paints what it can
    // honestly fill. Pass 2 asks for the whole scan and repaints everything.
    // The renderers are re-entrant, so this is two calls rather than a
    // restructured pipeline.
    //
    // renderMachine is deliberately NOT called on pass 1: its panes are agent
    // doors, terms and readiness, every one of which needs discovery. Drawing
    // them from a page-only payload would show "no agent doors" for a site that
    // simply had not been checked yet, which is the exact lie the phases flag
    // exists to prevent.
    var scan = (phases?: any) => {
      return fetch("/lens/fetch?url=" + encodeURIComponent(url) + (phases ? "&phases=" + phases : "")).then((r) => {
        var ct = r.headers.get("content-type") || "";
        if (ct.indexOf("json") < 0) throw new Error("The lens engine returned an unexpected response.");
        return r.json();
      });
    };

    scan("page")
      .then((j) => {
        if (!j || !j.ok) return; // pass 2 is authoritative; stay quiet here
        data = j;
        renderHuman();
        renderStatus();
        machineBody.innerHTML = '<div class="lx-spin">Read the page. Checking agent surfaces&hellip;</div>';
      })
      // A failed fast pass must not abort the real one, so swallow and continue.
      .catch(() => {})
      .then(() => {
        return scan();
      })
      .then((j) => {
        busy = false;
        if (!j || !j.ok) {
          showError(j);
          return;
        }
        data = j;
        renderHuman();
        renderMachine();
        renderBrowser();
        renderStatus();
        maybeAutoRunBrowser();
      })
      .catch((e: unknown) => {
        busy = false;
        machineBody.innerHTML = '<div class="lx-empty">Network error: ' + esc(e instanceof Error && e.message ? e.message : String(e)) + "</div>";
        statusBar.innerHTML = '<span class="err">Network error.</span>';
      });
  }

  // ---- head-to-head (vs) ------------------------------------------------
  // Two sites through one rubric, on the engine /lens/compare already runs for
  // machine callers. Mirrors lensVsFragment in _worker.js/lens.js: the server
  // copy is the no-JS floor for a shared ?url=&vs= link, this one renders the
  // vs form without a round-trip through the shell template. The single-scan
  // chrome (toolbar, mode note, panes) keeps its DOM and takes .lx-off, so
  // closing the comparison is a class flip back to whatever was there.
  var VS_SURFACES = [
    ["llms", "llms.txt"],
    ["markdown", "markdown negotiation"],
    ["mcp", "MCP"],
    ["agentCard", "an agent card"],
    ["apiCatalog", "an API catalog"],
  ];

  function vsHost(u) {
    try {
      return new URL(u).hostname.replace(/^www\./, "");
    } catch (e) {
      return String(u || "");
    }
  }

  // `source` is the payload's discovery.left or .right: live, cached, shared,
  // deferred, refused or none. A side whose discovery did not run carries null
  // doors, surfaces and tier, and printing those as "0" or "no machine surfaces
  // published" states facts about a site nobody asked. An older payload has no
  // `source` and a numeric `doors`, so it renders exactly as it always did.
  function vsColumn(s, source) {
    var host = vsHost(s.finalUrl || s.url);
    var levelKind = s.level >= 5 ? "ok" : s.level >= 3 ? "" : "warn";
    var deferred = source === "deferred" || !!(s.phases && s.phases.discoveryDeferred);
    var measured = !deferred && source !== "none" && !(s.phases && s.phases.discovery === false);
    var pub = VS_SURFACES.filter((x) => {
      return s.surfaces && s.surfaces[x[0]];
    })
      .map((x) => {
        return '<span class="lx-tag">' + esc(x[1]) + "</span>";
      })
      .join("");
    var surfaces =
      pub ||
      (measured && s.surfaces
        ? '<span class="lx-none">no machine surfaces published</span>'
        : '<span class="lx-none">not measured in this comparison' +
          (deferred ? ", deferred to stay under the subrequest cap; compare again to fill it in" : "") +
          "</span>");
    var refused = source === "refused" || !!(s.phases && s.phases.subrequestCap);
    if (refused)
      surfaces +=
        '<div class="lx-cap" style="margin-top:4px">The subrequest cap refused some of this side\'s probes, so those checks read as unknown rather than absent.</div>';
    var cost = s.cost
      ? "~" + fmtTok(s.cost.tokens) + " " + term("token", "tokens") + " &middot; " + fmtUsd(s.cost.usdPerRead) + "/read"
      : "no cost model (non-HTML)";
    var rows = [
      ["response", esc((s.status == null ? "?" : s.status) + " " + httpText(s.status || 0))],
      ["terms", esc(measured ? s.tier || "unknown" : "not measured")],
      ["agent doors", esc(measured && s.doors != null ? String(s.doors) : "not measured")],
      ["one model read", cost],
      ["payload", esc(bytes(s.bytes))],
      ["words", esc(String(s.wordCount || 0))],
    ]
      .map((row) => {
        return "<tr><td>" + esc(row[0]) + "</td><td>" + row[1] + "</td></tr>";
      })
      .join("");
    return (
      '<div class="lx-vs-col"><div class="lx-vs-h"><span>' +
      esc(host) +
      '</span><a href="/lens?url=' +
      esc(encodeURIComponent(s.url || "")) +
      '">full scan &rarr;</a></div>' +
      '<div class="lx-vs-body"><div class="lx-vs-score"><b>' +
      (s.readiness == null ? "?" : esc(s.readiness)) +
      "<span>/100</span></b>" +
      badge("Level " + (s.level == null ? "?" : s.level), levelKind, s.levelNote || "") +
      "<span>" +
      esc(s.levelName || "") +
      "</span></div>" +
      '<table class="lx-kv">' +
      rows +
      "</table>" +
      '<div class="lx-tags" style="margin-top:6px">' +
      surfaces +
      "</div></div></div>"
    );
  }

  function renderVs(payload) {
    if (!payload || !payload.ok) {
      vsSection.innerHTML = '<div class="lx-empty">' + esc((payload && payload.error) || "The comparison did not run.") + "</div>";
      return;
    }
    var L = payload.left,
      R = payload.right;
    var src = payload.discovery || {};
    var headline = "";
    if (L && R && L.readiness != null && R.readiness != null) {
      var win = L.readiness >= R.readiness ? L : R;
      var lose = win === L ? R : L;
      var extras = VS_SURFACES.filter((x) => {
        return win.surfaces && win.surfaces[x[0]] && !(lose.surfaces && lose.surfaces[x[0]]);
      }).map((x) => {
        return x[1];
      });
      var spread =
        win.readiness === lose.readiness
          ? "<b>" + esc(win.readiness) + " apiece.</b> Same score, one rubric."
          : "<b>" +
            esc(vsHost(win.finalUrl || win.url)) +
            " " +
            esc(win.readiness) +
            ", " +
            esc(vsHost(lose.finalUrl || lose.url)) +
            " " +
            esc(lose.readiness) +
            ".</b>";
      headline =
        '<div class="lx-vs-headline">' +
        spread +
        (extras.length
          ? " The gap is published surfaces: " + esc(extras.join(", ")) + "."
          : " Both publish the same surfaces; the gap sits in the individual checks.") +
        "</div>";
    }
    vsSection.innerHTML =
      '<div class="lx-vs-note">Two sites, one rubric, same evidence rules. Every number here links back to a full scan.</div>' +
      '<div class="lx-vs-grid">' +
      vsColumn(L || {}, src.left) +
      vsColumn(R || {}, src.right) +
      "</div>" +
      headline;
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
    if (vsBusy) return;
    left = (left || "").trim();
    right = (right || "").trim();
    if (!left || !right) return;
    vsBusy = true;
    urlInput.value = left;
    if (vsInput) vsInput.value = right;
    if (vsRow) vsRow.classList.remove("lx-off");
    setVsChrome(true);
    syncUrl(push !== false);
    vsSection.innerHTML = '<div class="lx-spin">Scanning both sites as AadharshBot&hellip;</div>';
    statusBar.innerHTML = "<span>Comparing <b>" + esc(vsHost(left)) + "</b> and <b>" + esc(vsHost(right)) + "</b> server-side&hellip;</span>";
    fetch("/lens/compare.json?left=" + encodeURIComponent(left) + "&right=" + encodeURIComponent(right))
      .then((r) => {
        return r.json();
      })
      .then((j) => {
        vsBusy = false;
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
        vsBusy = false;
        vsSection.innerHTML = '<div class="lx-empty">Network error: ' + esc(e instanceof Error && e.message ? e.message : String(e)) + "</div>";
        statusBar.innerHTML = '<span class="err">Network error.</span>';
      });
  }

  function exitVs(writeHistory) {
    if (vsInput) vsInput.value = "";
    setVsChrome(false);
    if (writeHistory !== false) syncUrl(true);
    if (data) renderStatus();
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

  function renderHuman() {
    if (data.framable) {
      bleed(true);
      setHumanH("Live", "loaded by your browser, like a real tab");
      humanBody.innerHTML =
        '<iframe class="lx-frame" src="' +
        esc(data.finalUrl) +
        '" sandbox="allow-same-origin allow-scripts allow-forms allow-popups allow-popups-to-escape-sandbox allow-modals"' +
        ' referrerpolicy="no-referrer-when-downgrade" loading="lazy"></iframe>';
      return;
    }
    renderShot();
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

  function renderShot() {
    var shotUrl = data.finalUrl;
    // LEAD WITH THE READABLE TEXT rather than an empty pane. A snapshot needs a
    // real headless Chrome: it can take most of a minute, and on a spent daily
    // budget it does not arrive at all. A featureless spinner for that long
    // reads as a hang, which is exactly what it looked like on 2026-08-14
    // (nytimes.com sat on the spinner for ~60s and then fell back). The reader
    // text is a real answer we already hold from the HTTP scan, so show it now
    // and let the snapshot UPGRADE it if it lands.
    renderReader(null, "Asking for a rendered snapshot as well");
    fetch("/lens/shot?url=" + encodeURIComponent(shotUrl))
      .then((r) => {
        var ct = r.headers.get("content-type") || "";
        if (r.ok && ct.indexOf("image/") === 0) {
          if (!data || (data.finalUrl || data.url) !== shotUrl) return;
          bleed(true);
          // The refusal is evidence, and we hold the refusing header: cite it.
          setHumanH(
            "Refused",
            (data.frameReason ? "framing refused (" + data.frameReason + ")" : "this site refuses to be framed") + "; a machine's render stands in",
          );
          return r.blob().then((b) => {
            // The scan may have moved on while headless Chrome took its minute.
            // Painting a stale snapshot under a new URL is the one failure here
            // that a viewer cannot spot, so drop it rather than show it.
            if (!data || (data.finalUrl || data.url) !== shotUrl) return;
            // revoke the previous snapshot's object URL before minting the next, and
            // again once this one has decoded. Overwriting innerHTML drops the <img> but
            // NOT the blob-URL registry entry, so scanning several framing-blocked sites
            // in a session (nytimes + stripe are both seeded chips) otherwise pins a full
            // Browser-Rendering PNG each.
            if (lastShotUrl) {
              URL.revokeObjectURL(lastShotUrl);
              lastShotUrl = null;
            }
            var objUrl = URL.createObjectURL(b);
            lastShotUrl = objUrl;
            var img = new Image();
            img.className = "lx-shot";
            img.alt = "Rendered snapshot of " + shotUrl;
            img.onload = () => {
              if (lastShotUrl === objUrl) {
                URL.revokeObjectURL(objUrl);
                lastShotUrl = null;
              }
            };
            img.src = objUrl;
            humanBody.innerHTML = "";
            humanBody.appendChild(img);
          });
        }
        return r
          .json()
          .then((j) => {
            renderReader(shotTrouble(j, r.status) || (j && j.error) || "snapshot failed (" + r.status + ")");
          })
          .catch(() => {
            renderReader(shotTrouble(null, r.status) || "snapshot failed (" + r.status + ")");
          });
      })
      .catch(() => {
        renderReader("The snapshot request did not go through");
      });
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
    if (!window.LensBrowser) {
      browserBody.innerHTML =
        '<div class="lx-browser-intro"><b>Browser Run:</b> rendered HTML, screenshot, Markdown, and accessibility tree.' +
        '<button class="lx-browser-run" type="button" id="lx-browser-run">Run snapshot</button></div>';
      var button = document.getElementById("lx-browser-run");
      if (button) button.addEventListener("click", runBrowser);
      return;
    }
    window.LensBrowser.mount(browserBody, data, browserData, runBrowser, browserRecipeData);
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
    runBrowser();
  }

  function runBrowser(recipeId?: any) {
    if (browserBusy || !data) return;
    // A chip handler is an event listener, so it would otherwise pass a
    // MouseEvent in here and encode "[object PointerEvent]" into the query.
    if (asText(recipeId) === null) recipeId = "";
    browserBusy = true;
    // Same staleness guard as the lazy tabs: Browser Run is the slowest call on
    // the page (one rendered session, about 19 s), so a second scan landing
    // first is common, and site A's snapshot must not become site B's. Before
    // this guard it did, and A's still-busy flag refused B's own auto-run.
    var targetUrl = data.finalUrl || data.url;
    var stale = () => !data || (data.finalUrl || data.url) !== targetUrl;
    function runLoaded() {
      if (!window.LensBrowser) {
        browserBusy = false;
        renderBrowser();
        return;
      }
      window.LensBrowser.run(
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
        (e) => {
          // false tells the island this run is stale, so it paints nothing
          if (stale()) return false;
          browserBusy = false;
          return true;
        },
        runBrowser,
        recipeId,
      );
    }
    if (window.LensBrowser) {
      runLoaded();
      return;
    }
    var script = document.createElement("script");
    script.src = "/lens-browser.js?v=1";
    script.onload = runLoaded;
    script.onerror = () => {
      browserBusy = false;
      renderBrowser();
    };
    document.head.appendChild(script);
  }

  // The readable view: title + outline + stripped text. It is the FIRST thing
  // the pane shows for an unframable site and the last thing it falls back to,
  // which is why it takes two different notes. `pending` means a snapshot is
  // still in flight, so the header must not yet claim there is none.
  function renderReader(note, pending?: any) {
    bleed(false);
    setHumanH(
      "Reader",
      pending ? "embedding blocked, so here is the readable text while a snapshot is fetched" : "embedding blocked, no snapshot, so here is the readable text",
    );
    var a = data.anatomy;
    var out = "";
    if (pending) out = '<div class="lx-fallback-note lx-pending">' + esc(pending) + "&hellip;</div>";
    else if (note) out = '<div class="lx-fallback-note">' + esc(String(note).replace(/\.\s*$/, "")) + ". Showing the readable text instead.</div>";
    if (!a) {
      humanBody.innerHTML = out + '<div class="lx-empty">No readable text either.</div>';
      return;
    }
    var title = (data.structured && data.structured.title) || "";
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

  function lensFocus() {
    var a = data.anatomy || {};
    var s = data.structured || {};
    var ag = data.agent || {};
    var st = ag.strategy || {};
    var d = data.discovery || {};
    var t = data.terms || {};
    var jsonld = s.jsonld ? s.jsonld.length : 0;
    var micro = s.microdata && s.microdata.itemtypes ? s.microdata.itemtypes.length : 0;
    var rdfa = s.rdfa && s.rdfa.typeof ? s.rdfa.typeof.length : 0;
    var mf = s.microformats ? s.microformats.length : 0;

    var entityTypes: string[] = [];
    (s.jsonld || []).forEach((b) => {
      (b.types || []).forEach((x) => {
        if (entityTypes.indexOf(x) < 0) entityTypes.push(x);
      });
    });
    var title,
      badgeData,
      caption,
      rows,
      extra = "";

    if (lens === "readiness") {
      var rr = data.readiness || {};
      var rf = rr.field || {};
      var firstFix = rr.nextActions && rr.nextActions[0];
      title = "Field evidence focus";
      badgeData = { text: rf.overall == null ? "unknown" : rf.overall + "/100", kind: rf.overall >= 75 ? "ok" : "warn" };
      caption = "This is what Lens observed itself; external standards and Readability recovery join it only in Agent-ready?.";
      rows = {
        "identified fetch": data.status == null ? "unknown" : data.status,
        "bot samples": rr.botViews ? rr.botViews.length : 0,
        "machine door": data.agent && data.agent.strategy ? data.agent.strategy.verdict : "unknown",
        "next standards gap": firstFix ? readinessCopy(firstFix).label : "none observed",
      };
    } else if (lens === "anatomy") {
      var alt = a.imgTotal ? a.imgTotal - a.imgNoAlt + " / " + a.imgTotal + " images have alt" : "no images found";
      title = "Anatomy focus";
      badgeData = { text: data.status + " " + httpText(data.status), kind: data.status >= 200 && data.status < 400 ? "ok" : "warn" };
      caption = "Can a machine get a usable reading surface before it knows what the page means?";
      rows = {
        "response": (data.contentType || "(none)") + " · " + bytes(a.rawBytes),
        "shape": (a.headings ? a.headings.length : 0) + " headings · " + (a.wordCount || 0) + " words",
        "accessibility": alt,
        "headers": Object.keys(data.headers || {}).length + " received",
      };
    } else if (lens === "reader") {
      // Without this branch `reader` falls off the end of the chain into the
      // Discovery focus, which would caption the pane with the wrong question.
      var rd = readerData;
      var dropped = rd && rd.ok && rd.dropped ? rd.dropped.pct : null;
      title = "Reader focus";
      badgeData = {
        text: rd == null ? "not run" : !rd.ok ? "failed" : dropped == null ? "n/a" : dropped + "% dropped",
        kind: rd == null ? "" : !rd.ok ? "warn" : dropped >= 50 ? "warn" : "ok",
      };
      caption = "How much of this page survives a reader-mode extractor, and how much of what survives is not prose.";
      rows =
        rd && rd.ok
          ? {
              "as served": (rd.source ? rd.source.words : "?") + " words",
              "extractor kept": (rd.kept ? rd.kept.words : "?") + " words",
              "control labels kept": rd.controls ? rd.controls.kept + " of " + rd.controls.total : "not counted",
              "extractor": rd.extractor ? rd.extractor.name + " " + rd.extractor.version : "readability",
            }
          : {
              "status": rd == null ? "not run: this lens costs a second fetch" : "extraction failed",
              "what it is": "a third-party extractor's opinion, not the served bytes",
              "engine": "readability (Apache-2.0), in its own Worker",
            };
    } else if (lens === "wire") {
      // Same reason the reader branch exists: without it `wire` falls off the end
      // of the chain into the Discovery focus and captions the pane with the
      // wrong question.
      var wd = wireData;
      var third = wd && wd.ok ? wd.thirdParty.bytesPct : null;
      title = "Wire focus";
      badgeData = {
        text: wd == null ? "not run" : !wd.ok ? "failed" : third + "% third-party",
        kind: wd == null ? "" : !wd.ok ? "warn" : third >= 60 ? "warn" : third >= 30 ? "" : "ok",
      };
      caption = "What loading this page actually spends, and how much of it goes to somebody who wrote none of it.";
      rows =
        wd && wd.ok
          ? {
              "requests": wd.requests + " to " + wd.hostTotal + " host" + (wd.hostTotal === 1 ? "" : "s"),
              "transferred": bytes(wd.bytes),
              "third-party": wd.thirdParty.requests + " requests · " + bytes(wd.thirdParty.bytes),
              "load": wd.loadFired ? wd.navMs + " ms" : "load event never fired",
            }
          : {
              "status": wd == null ? "not run: this lens costs a whole browser instance" : "the trace failed",
              "what it is": "one cold load recorded over CDP, as a declared bot",
              "why it is opt-in": "ten browser-minutes a day, shared with every other browser lens",
            };
    } else if (lens === "structured") {
      title = "Structured focus";
      badgeData = { text: jsonld || micro || rdfa || mf ? "signals found" : "mostly untyped", kind: jsonld || micro || rdfa || mf ? "ok" : "off" };
      caption = "What entities and relationships can be lifted from the markup without guessing?";
      rows = {
        "title": s.title || "(untitled)",
        "schema": jsonld + " JSON-LD · " + micro + " microdata · " + rdfa + " RDFa",
        "microformats": mf + " class signal" + (mf === 1 ? "" : "s"),
        "preview": has(s.og) ? "Open Graph card present" : "no Open Graph card",
      };
      if (entityTypes.length) extra = tags(entityTypes.slice(0, 18));
    } else if (lens === "ai") {
      var md = ag.mdNegotiation && ag.mdNegotiation.supported ? "negotiated text/markdown" : "HTML only";
      var markdownTier = ((data.cost && data.cost.tiers) || []).filter((x) => {
        return x.key === "markdown";
      })[0];
      var directives = (data.ai && data.ai.directives) || {};
      title = "AI view focus";
      badgeData = { text: markdownTier ? "~" + fmtTok(markdownTier.tokens) + " tok" : md, kind: markdownTier ? "ok" : "warn" };
      caption = "What a model can ingest, how much context it costs, and whether the site offers a cleaner representation.";
      rows = {
        "representation": md + " · " + bytes(((data.ai && data.ai.markdown) || "").length),
        "directives": directives.metaRobots || directives.xRobotsTag || directives.namesAiCrawlers ? "crawler signals published" : "no AI-specific signal",
        "curation": data.ai && data.ai.llmsTxtPresent ? "llms.txt present" : "no llms.txt",
        "cheapest shortcut": markdownTier ? "markdown is the selected compact read" : "none observed",
      };
    } else if (lens === "terms") {
      var tier = (t.spectrum && t.spectrum.tier) || "unknown";
      var blocked = (t.scoreboard || []).filter((b) => {
        return b.verdict === "block";
      }).length;
      var enforcement = t.enforcement && (t.enforcement.challenged ? "bot challenge" : t.enforcement.blocked ? "fetch refused" : "fetch passed");
      title = "Terms focus";
      badgeData = { text: tier, kind: tier === "open" ? "ok" : "warn" };
      caption = "Is reading open, merely requested, actively enforced, or priced? Published policy and observed behavior stay separate.";
      rows = {
        "spectrum": tier,
        "robots": t.robotsUnknown
          ? "unknown / unreachable"
          : t.robotsPresent
            ? blocked + " of " + (t.scoreboard || []).length + " bots blocked"
            : "no robots.txt",
        "enforcement": enforcement || "not observed",
        "price": t.paid && t.paid.http402 ? "402 Payment Required" : "no payment signal",
      };
    } else {
      var doors = [ag.mcp, ag.nlweb, ag.webmcp, ag.agentCard, ag.openapi, ag.apiCatalog].filter((x) => {
        return x && (x.verdict === "yes" || x.verdict === "likely" || x.verdict === "maybe" || x.present || x.found);
      }).length;
      var maps = (d.llmsTxt && d.llmsTxt.ok ? 1 : 0) + (d.sitemapXml && d.sitemapXml.ok ? 1 : 0);
      title = "Discovery focus";
      badgeData = { text: st.verdict || "unknown", kind: st.verdict === "agent-native" ? "ok" : st.verdict === "agent-readable" ? "" : "warn" };
      caption = "What can an agent discover before it has to drive the human page?";
      rows = {
        "strategy": st.note || st.verdict || "unknown",
        "site maps": maps + " of 2 found · llms.txt / sitemap.xml",
        "agent doors": doors + " declared or probable",
        "feeds": (d.feeds || []).length + " advertised",
      };
    }
    return '<div class="lx-focus">' + section(title, badgeData, caption, kvTable(rows) + extra) + "</div>";
  }

  // Agent trace: what one agent would actually DO here, narrated only from
  // evidence already in the envelope — no LLM call, no new fetch. It turns the
  // six lenses of evidence into a single line of consequence ("task: BLOCKED"),
  // which is the "so what does this mean for an agent" the rest of the page implies
  // but never says. Styled as an XP console.
  function agentTrace() {
    var a = data.anatomy || {};
    var s = data.structured || {};
    var d = data.discovery || {};
    var ag = data.agent || {};
    var st = ag.strategy || {};
    var c = data.cost && data.cost.tiers && data.cost.tiers[0];
    var rate = (data.cost && data.cost.rates && data.cost.rates[0]) || { usdPerMtok: 3 };

    var lines: string[] = [];
    function line(kind, text) {
      lines.push({ kind: kind, text: text });
    }

    // READ
    var costNote = c ? " (~" + fmtTok(c.tokens) + " tok, " + fmtUsd((c.tokens / 1e6) * rate.usdPerMtok) + " at " + (rate.model || "Sonnet") + " rates)" : "";
    line(
      "ok",
      "GET " +
        (data.finalUrl || data.url) +
        " as an agent → " +
        data.status +
        " " +
        esc(httpText(data.status)) +
        ", " +
        (data.contentType || "?") +
        ", " +
        bytes(a.rawBytes) +
        costNote +
        ".",
    );
    var md = ag.mdNegotiation;
    if (md && md.supported) line("ok", "Asked for text/markdown → the site served a clean machine copy. No HTML tax.");
    else line("warn", "Asked for text/markdown → still HTML. Paying the token tax to read markup meant for a browser.");
    // UNDERSTAND
    var jsonld = (s.jsonld || []).length;
    if (jsonld) {
      var types: string[] = [];
      (s.jsonld || []).forEach((b) => {
        (b.types || []).forEach((x) => {
          if (types.indexOf(x) < 0) types.push(x);
        });
      });
      line(
        "ok",
        "Parsed structured data → " +
          jsonld +
          " JSON-LD block" +
          (jsonld === 1 ? "" : "s") +
          (types.length ? " (" + types.slice(0, 4).join(", ") + ")" : "") +
          ". Entities without guessing.",
      );
    } else {
      line("warn", "Looked for a typed entity graph → none. Any structure must be inferred from the prose.");
    }
    // ACT
    var action = st.action && st.action.length;
    if (action) line("ok", "Probed for an action surface → " + st.action.join(", ") + ". It can call, not just read.");
    else {
      var doorNote = d.agentsMd && d.agentsMd.present ? " (an AGENTS.md exists, but that's instructions, not a callable endpoint)" : "";
      line(
        "warn",
        "Probed for a callable contract (MCP, OpenAPI, agent-card)" +
          doorNote +
          " → none. To do anything it must drive the human page and guess at side effects.",
      );
    }
    // AUTHORIZE
    var authority =
      (d.oauthProtectedResource && d.oauthProtectedResource.ok) ||
      (d.oauthDiscovery &&
        ((d.oauthDiscovery.openidConfiguration && d.oauthDiscovery.openidConfiguration.ok) ||
          (d.oauthDiscovery.oauthAuthorizationServer && d.oauthDiscovery.oauthAuthorizationServer.ok)));
    // A site that declares every operation keyless has no permission to scope,
    // so a missing consent boundary there is not a gap (lensKeylessDeclaration).
    var keyless = !authority && data.readiness && data.readiness.keyless;
    if (authority) line("ok", "Checked for a delegated-authority boundary → OAuth discovery present. A user could grant scoped access.");
    else if (keyless) line("ok", "Checked for a consent boundary → not applicable: " + keyless + ", so there is no credential to delegate.");
    else line("warn", "Checked for a consent boundary → none. No scoped, revocable way to act on a user's behalf.");

    var verdict, vkind;
    if (action && authority) {
      verdict = "ACT: this site was built for agents. A task with side effects can run against a real contract.";
      vkind = "ok";
    } else if (action && keyless) {
      verdict = "ACT: this site was built for agents. Its contract needs no credential, so an agent calls it as itself.";
      vkind = "ok";
    } else if (action) {
      verdict = "ACT (unsafe): an action surface exists, but with no consent boundary an agent acts without scoped permission.";
      vkind = "warn";
    } else {
      verdict = "BLOCKED: a task needing action can't complete. An agent can read this page, but not do anything here without a human driving a browser.";
      vkind = "no";
    }
    line(vkind, "task verdict → " + verdict);

    var body = lines
      .map((l) => {
        var glyph = l.kind === "ok" ? "✓" : l.kind === "no" ? "✗" : "•";
        // glossify LAST, over already-escaped text: it inserts real tags, and the
        // only thing making that safe is esc() having removed every < and > first.
        return (
          '<div class="lx-trace-line ' +
          l.kind +
          '"><span class="lx-trace-g">' +
          glyph +
          "</span><span>" +
          glossify(esc(l.text).replace(/&amp;times;/g, "&times;")) +
          "</span></div>"
        );
      })
      .join("");
    return section(
      "Agent trace",
      { text: "what an agent would do", kind: vkind === "no" ? "warn" : vkind },
      "One agent's attempt at a task on this URL, narrated only from evidence Lens already gathered. No model was called.",
      '<div class="lx-trace">' + body + "</div>",
    );
  }

  function machineBrief() {
    var a = data.anatomy || {};
    var s = data.structured || {};
    var d = data.discovery || {};
    var ag = data.agent || {};
    var st = ag.strategy || {};
    var t = data.terms || {};
    var jsonldCount = s.jsonld ? s.jsonld.length : 0;
    var microCount = s.microdata && s.microdata.itemtypes ? s.microdata.itemtypes.length : 0;
    var rdfaCount = s.rdfa && s.rdfa.typeof ? s.rdfa.typeof.length : 0;
    var relCount = s.relLinks ? s.relLinks.length : 0;
    var title = s.title || "(untitled)";
    var robots = d.robotsTxt && d.robotsTxt.ok ? "robots.txt answered" : d.robotsTxt && d.robotsTxt.error ? "robots.txt unknown" : "no robots.txt";
    var spectrum = t.spectrum && t.spectrum.tier ? t.spectrum.tier : "unknown";
    var facts = {
      "url": data.finalUrl,
      "title": title,
      "response": data.status + " " + httpText(data.status),
      "content-type": data.contentType || "(none)",
      "payload": bytes(a.rawBytes) + (data.truncated ? " (capped)" : ""),
      "headings": a.headings ? a.headings.length : 0,
      "links in head": relCount,
      "fetched as": data.fetchedBy || "identified bot",
    };
    // Everything this function returns is static across the tab strip, which is
    // why the whole of it renders ABOVE the tabs (renderMachine). The agent
    // trace and the per-lens focus block both used to open this briefing; the
    // trace moved up beside it, and lensFocus() moved DOWN under the tabs,
    // because it is the one part of the old briefing a tab does change.
    var out =
      '<div class="lx-brief-lede"><b>Machine briefing.</b> This is a reconstruction from the response and the probes Lens actually ran. It describes available evidence; it does not claim that a site has agreed to a new interface.</div>';
    out += section("Observed document", { text: "observed", kind: "ok" }, "The minimum contract a machine can recover from this response.", kvTable(facts));
    out += section(
      "Machine affordances",
      { text: st.verdict || "unknown", kind: st.verdict === "agent-native" ? "ok" : st.verdict === "agent-readable" ? "" : "warn" },
      "A readable page, a declared action surface, and permission are separate signals.",
      briefTable([
        ["read", (data.contentType || "response") + ", " + bytes(a.rawBytes), "observed", "ok"],
        [
          "structure",
          jsonldCount + " JSON-LD, " + microCount + " microdata, " + rdfaCount + " RDFa type(s)",
          jsonldCount || microCount || rdfaCount ? "found" : "absent",
          jsonldCount || microCount || rdfaCount ? "ok" : "off",
        ],
        [
          "discover",
          (d.llmsTxt && d.llmsTxt.ok ? "llms.txt" : "") + (d.sitemapXml && d.sitemapXml.ok ? " + sitemap" : "") || "site files not found",
          (d.llmsTxt && d.llmsTxt.ok) || (d.sitemapXml && d.sitemapXml.ok) ? "found" : "absent",
          (d.llmsTxt && d.llmsTxt.ok) || (d.sitemapXml && d.sitemapXml.ok) ? "ok" : "off",
        ],
        [
          "action",
          st.action && st.action.length ? st.action.join(", ") : "no declared action surface",
          st.action && st.action.length ? "found" : "absent",
          st.action && st.action.length ? "ok" : "off",
        ],
        [
          "policy",
          robots + "; spectrum: " + spectrum,
          robots === "robots.txt answered" ? "observed" : "unknown",
          robots === "robots.txt answered" ? "" : "warn",
        ],
        [
          "markdown",
          ag.mdNegotiation && ag.mdNegotiation.supported ? "same URL serves text/markdown" : "HTML response stays HTML",
          ag.mdNegotiation && ag.mdNegotiation.supported ? "supported" : "absent",
          ag.mdNegotiation && ag.mdNegotiation.supported ? "ok" : "off",
        ],
      ]),
    );
    var briefText =
      "# observed\n" +
      "url       " +
      data.finalUrl +
      "\n" +
      "title     " +
      title +
      "\n" +
      "response  " +
      data.status +
      " " +
      httpText(data.status) +
      "\n" +
      "read      " +
      (data.contentType || "unknown") +
      " · " +
      bytes(a.rawBytes) +
      "\n" +
      "structure " +
      jsonldCount +
      " JSON-LD · " +
      microCount +
      " microdata · " +
      rdfaCount +
      " RDFa\n" +
      "action    " +
      (st.action && st.action.length ? st.action.join(", ") : "none observed") +
      "\n\n" +
      "# boundaries\n" +
      "identity  " +
      (data.fetchedBy || "identified fetch") +
      "\n" +
      "policy    " +
      robots +
      " · " +
      spectrum +
      "\n" +
      "sidefx    Lens inspected; it submitted no forms or tools";
    out += section(
      "Copyable machine brief",
      { text: "plain text" },
      "The compact representation an agent could carry forward without the browser chrome.",
      pre(briefText, true),
    );
    out += section(
      "Boundaries",
      { text: "explicit", kind: "warn" },
      "",
      '<ul class="lx-why"><li>Lens fetched as ' +
        esc(data.fetchedBy || "an identified bot") +
        "; no other bot identity was tested.</li>" +
        "<li>Robots policy describes a request; the enforcement result appears separately in the Terms lens.</li>" +
        "<li>Reading a page does not grant permission to act on a user's behalf.</li></ul>",
    );
    return out;
  }

  // ONE source of truth for whether a counterfactual's surface is already published,
  // read off the SAME data.readiness.checks the projection scores against. deltaView
  // used to HARDCODE authority (and receipt) as never-observed while readinessProjection
  // read authority from the oauth checks, so a scan of aadhar.sh (which ships
  // /.well-known/oauth-protected-resource) showed "Delegated authority" as missing in the
  // Delta view and present in the Readiness tab at once. markdown/contract/authority now
  // derive from these checks in both places; semantic has no single readiness check (it is
  // computed from structured data) and receipt has no probe backing it yet.
  //
  // This answers "is the SURFACE published", which is no longer the same question as
  // "is the STAGE satisfied". Read is satisfied by the fetch actually carrying words,
  // so markdown negotiation feeds that stage's `signal` and not its `observed`.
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
  // Every check behind a stage was declared not applicable by the site, which
  // satisfies the stage without claiming a surface was published.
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
  // A probe that never answered (a 5xx, a timeout, the subrequest cap) grades its
  // check "unknown". Reading that as "missing" would claim the surface is absent
  // when nobody got to look, so the Delta path says so instead.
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

  function deltaView() {
    var s = data.structured || {};
    var d = data.discovery || {};
    var ag = data.agent || {};
    var st = ag.strategy || {};
    var checks = (data.readiness && data.readiness.checks) || {};
    var jsonld = s.jsonld && s.jsonld.length > 0;
    var semantic = jsonld || (s.microdata && s.microdata.itemtypes && s.microdata.itemtypes.length) || (s.rdfa && s.rdfa.typeof && s.rdfa.typeof.length);
    var action = st.action && st.action.length > 0; // the agent strategy's action surface, for the evidence line below

    // Reading is the one stage on this path Lens MEASURES rather than infers from a
    // published surface: the identified fetch either came back carrying words or it
    // did not. So markdown negotiation is an upgrade INSIDE this stage rather than
    // its gate. A page handing a bot 600 words of plain HTML is readable whether or
    // not it also answers text/markdown, and scoring Read on the negotiation alone
    // reported every such page as unreadable. Same two predicates the field score
    // already uses (identifiedFetch, usableBody), so the two cannot disagree.
    var an = data.anatomy || {};
    var words = Number.isFinite(an.wordCount) ? an.wordCount : null;
    var fetchOk = data.status >= 200 && data.status < 400 && !data.bodyUnreadable;
    var canRead = !!(fetchOk && words >= 40);

    var cf = [
      {
        key: "markdown",
        label: "Clean machine text",
        stage: "Read",
        observed: canRead,
        signal: cfObserved("markdown", checks),
        detail: "Serve a deliberate text/markdown representation from the same URL.",
      },
      {
        key: "semantic",
        label: "Entity schema",
        stage: "Understand",
        observed: !!semantic,
        detail: "Publish stable entities and properties a parser can validate.",
      },
      {
        key: "contract",
        label: "Action contract",
        stage: "Act",
        observed: cfObserved("contract", checks),
        unknown: cfUnknown("contract", checks),
        detail:
          "Describe callable operations, their parameters, and side effects. In 2026 this contract is landing as MCP servers and agent CLIs, not the OpenAPI files that mostly never shipped.",
      },
      {
        key: "authority",
        label: "Delegated authority",
        stage: "Authorize",
        observed: cfObserved("authority", checks),
        na: cfNotApplicable("authority", checks),
        unknown: cfUnknown("authority", checks),
        detail: "Add a consent boundary with scopes and an explicit user approval.",
      },
      {
        key: "receipt",
        label: "A result receipt",
        stage: "Confirm",
        observed: false,
        detail:
          "Return a durable result with origin, time, and provenance. No probe measures this surface yet, so it is always shown as a projection, never as observed.",
      },
    ];
    var controls =
      '<div class="lx-cf-grid">' +
      cf
        .map((x) => {
          var on = !!counterfactuals[x.key];
          return (
            '<div class="lx-cf-card"><h4>' +
            esc(x.label) +
            "</h4><p>" +
            esc(x.detail) +
            "</p>" +
            '<button class="lx-cf-toggle" type="button" data-cf="' +
            esc(x.key) +
            '" aria-pressed="' +
            (on ? "true" : "false") +
            '"><span class="lx-cf-dot" aria-hidden="true"></span>' +
            (on ? "on" : "off") +
            "</button></div>"
          );
        })
        .join("") +
      "</div>";
    // The five stages are a CHAIN and this rendered them as five detached booleans,
    // so the lab would draw a machine that understood a page it could not read.
    // Measured 2026-08-15: stripe.com and nytimes.com both publish structured
    // entities and both fail markdown negotiation, so that inverted route was the
    // COMMON case rather than an edge one. A stage is reachable only once every
    // stage above it is satisfied, by observation or by a flipped switch, and a real
    // signal sitting below the break reads as published-and-unreached rather than as
    // a rung somebody climbs. Flipping one switch therefore lights the rest of the
    // ladder, which is the lesson a micro-world is for.
    var open = true,
      reached: any = null,
      stopStage: any = null;
    var path = cf
      .map((x) => {
        var signal = x.signal == null ? x.observed : x.signal;
        var satisfied = x.observed || !!x.na || !!counterfactuals[x.key];
        var state, copy;
        if (!open) {
          state = { text: "unreached", kind: "off" };
          copy = signal ? "This surface is published. Nothing upstream carries a machine to it." : "Nothing upstream carries a machine this far.";
        } else if (x.observed) {
          state = { text: "observed", kind: "ok" };
          copy =
            x.key === "markdown"
              ? words +
                " words reached an identified bot." +
                (signal ? " The same URL also answers text/markdown." : " There is no deliberate machine text; the switch adds one.")
              : "published signal found";
        } else if (x.na) {
          state = { text: "not applicable", kind: "ok" };
          copy = "The site declares every operation keyless, so there is no authority to delegate.";
        } else if (counterfactuals[x.key]) {
          state = { text: "counterfactual", kind: "warn" };
          copy = x.detail;
        } else if (x.unknown) {
          state = { text: "unknown", kind: "warn" };
          copy = "The probe for this surface did not answer, so Lens cannot say whether it is published.";
        } else {
          state = { text: "missing", kind: "off" };
          copy =
            x.key === "markdown"
              ? !fetchOk
                ? "The identified fetch returned no readable response."
                : words === null
                  ? "The response body was never parsed."
                  : "Only " + words + " words survived the fetch."
              : "no matching surface observed";
        }
        if (open) {
          if (satisfied) reached = x.stage;
          else {
            open = false;
            stopStage = x.stage;
          }
        }
        return (
          '<div class="lx-stage"><div class="lx-stage-name">' +
          esc(x.stage) +
          '</div><div class="lx-stage-copy">' +
          badge(state.text, state.kind) +
          esc(copy) +
          "</div></div>"
        );
      })
      .join("");
    var intro =
      '<div class="lx-delta-intro"><b>Counterfactual lab.</b> Turn on one piece of web infrastructure and watch the route change. The stages compound: a machine that cannot read this page never gets as far as understanding it, so the route stops where the chain breaks. Green means Lens observed a signal. Amber means this page is simulating the addition locally, or that a probe never answered.</div>';
    var proof =
      '<div class="lx-proof"><b>Current evidence:</b> ' +
      esc(
        (d.llmsTxt && d.llmsTxt.ok
          ? "llms.txt is present. "
          : d.llmsTxt && d.llmsTxt.error
            ? "The llms.txt probe did not answer. "
            : "No llms.txt observed. ") +
          (action ? "An action surface answered. " : "No action surface answered. ") +
          (semantic ? "Structured data exists." : "Structured entity data is absent."),
      ) +
      "</div>";
    var deltaText = cf
      .filter((x) => {
        return counterfactuals[x.key];
      })
      .map((x) => {
        return "+ " + x.stage.toLowerCase() + " · " + x.label;
      })
      .join("\n");

    // The wire group: transport counterfactuals that sit under the same task path.
    // Both read straight off data.wire (dictionary from the site's own response
    // headers, ECH from a DoH HTTPS-record lookup), so "observed" here is real, not
    // a projection. Deliberately kept below the task path — this is the knob folks
    // rarely turn on, not the headline.
    var w = data.wire || {};
    var wireDict = w.dictionary || {};
    var wireEch = w.ech || {};
    var wire = [
      {
        key: "dictionary",
        label: "Shared compression dictionary",
        observed: !!wireDict.observed,
        state: wireDict.observed
          ? { text: "advertised", kind: "ok" }
          : counterfactuals.dictionary
            ? { text: "counterfactual", kind: "warn" }
            : { text: "not offered", kind: "off" },
        detail:
          "Advertise a compression dictionary so a returning agent fetches a small delta against the copy it already holds, in place of the whole page. The trade: Available-Dictionary names the exact copy a client holds, so the origin (or a CDN managing dictionaries for it) learns cache state as the price of the byte win.",
      },
      {
        key: "ech",
        label: "Encrypted Client Hello",
        observed: !!wireEch.observed,
        state: wireEch.observed
          ? { text: "configured", kind: "ok" }
          : wireEch.recordPresent && !wireEch.parsed
            ? { text: "record unread", kind: "warn" }
            : counterfactuals.ech
              ? { text: "counterfactual", kind: "warn" }
              : { text: "not configured", kind: "off" },
        detail: "Encrypt the TLS handshake server name so an on-path observer cannot see which site the fetch is for.",
      },
    ];
    var wireControls =
      '<div class="lx-cf-grid">' +
      wire
        .map((x) => {
          var on = !!counterfactuals[x.key];
          return (
            '<div class="lx-cf-card"><h4>' +
            esc(x.label) +
            " " +
            badge(x.state.text, x.state.kind) +
            "</h4><p>" +
            esc(x.detail) +
            "</p>" +
            '<button class="lx-cf-toggle" type="button" data-cf="' +
            esc(x.key) +
            '" aria-pressed="' +
            (on ? "true" : "false") +
            '"><span class="lx-cf-dot" aria-hidden="true"></span>' +
            (on ? "on" : "off") +
            "</button></div>"
          );
        })
        .join("") +
      "</div>";
    var wireProof =
      '<div class="lx-proof"><b>On the wire:</b> ' +
      esc(
        (wireDict.observed
          ? "This site advertises a compression dictionary, so a returning fetch can be a delta against the copy the client already holds. "
          : "This site ships full responses, so a returning fetch re-transfers the whole page. ") +
          (wireEch.observed
            ? "ECH is configured in DNS, so the handshake hides which site the fetch is for."
            : wireEch.recordPresent
              ? "An HTTPS record is published but carries no ECH, so the destination name travels in the clear."
              : "No ECH in DNS, so the destination name travels in the clear."),
      ) +
      "</div>";
    var wireCap =
      "A dictionary was worth 87-97% fewer bytes on the aadhar.sh shell (measured 2026-07); the token win follows for an agent that re-reads only the delta. ECH changes what a network observer learns, leaving the byte count alone.";
    var wireOn = wire
      .filter((x) => {
        return !!counterfactuals[x.key];
      })
      .map((x) => {
        return "+ wire · " + x.label;
      })
      .join("\n");
    var allDelta = [deltaText, wireOn].filter(Boolean).join("\n");
    var routeLine = "reaches " + (reached ? reached.toLowerCase() : "nothing") + (stopStage ? ", stops at " + stopStage.toLowerCase() : ", complete");

    return (
      intro +
      section(
        "Infrastructure switches",
        null,
        "Each switch adds one piece of infrastructure at one stage. A later stage becomes reachable only once every stage above it holds.",
        controls,
      ) +
      section(
        "The route",
        { text: "no score" },
        "A task path is more useful here than a readiness number. Each stage depends on the one above it, so the route stops at the first stage nothing satisfies.",
        '<div class="lx-path">' + path + "</div>" + proof,
      ) +
      section(
        "The wire",
        { text: "transport" },
        "Two knobs under the same task path: what the wire carries, and what it hides. Folks rarely turn either on.",
        wireControls + wireProof + '<div class="lx-cap">' + esc(wireCap) + "</div>",
      ) +
      section(
        "What this proves",
        { text: "local simulation", kind: "warn" },
        "Counterfactuals clarify a missing contract; they do not create a real endpoint on the scanned site.",
        pre("# route\n" + routeLine + "\n\n# delta\n" + (allDelta || "(no switches on)"), true),
      ) +
      '<div class="lx-cf-credit">Papert&rsquo;s micro-world: flip, predict, check. After <a href="https://www.geoffreylitt.com/2026/07/02/understanding-is-the-new-bottleneck">Geoffrey Litt&rsquo;s &ldquo;Understanding is the new bottleneck&rdquo;</a>.</div>'
    );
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

  // Fix copy only. Labels used to live here too and silently won over the ones the
  // worker ships on every readiness item (LENS_READINESS_META), so a label renamed
  // server-side changed the SSR text but not the hydrated text. Labels now come off
  // the envelope item; this map is just key -> how-to-fix, which the worker never carries.
  var READINESS_FIX = {
    robotsTxt: "Publish a valid /robots.txt with explicit User-agent rules and a Sitemap directive.",
    sitemap: "Publish /sitemap.xml and reference it from robots.txt.",
    linkHeaders: "Add RFC 8288 Link relations for your sitemap, docs, API catalog, or alternate machine representation.",
    dnsAid: "Publish a DNSSEC-signed _index._agents.<domain> SVCB/HTTPS record for machine discovery.",
    markdownNegotiation: "Return text/markdown when a client sends Accept: text/markdown, while keeping HTML for browsers.",
    robotsTxtAiRules: "Declare explicit GPTBot, ClaudeBot, CCBot, and other AI crawler rules in robots.txt.",
    contentSignals: "Add Content-Signal directives for ai-train, ai-input, and search to robots.txt.",
    webBotAuth: "Publish a valid JWKS at /.well-known/http-message-signatures-directory.",
    apiCatalog: "Publish /.well-known/api-catalog as application/linkset+json with service-desc and service-doc links.",
    oauthDiscovery: "Publish OAuth/OIDC discovery metadata with issuer and token endpoints.",
    oauthProtectedResource: "Publish /.well-known/oauth-protected-resource with authorization_servers and scopes_supported.",
    authMd: "Publish /auth.md with agent registration instructions and link it to your OAuth metadata.",
    mcpServerCard: "Publish /.well-known/mcp/server-card.json with serverInfo, transport, and capabilities.",
    a2aAgentCard: "Publish /.well-known/agent-card.json describing the agent's interfaces, capabilities, and skills.",
    agentSkills: "Publish /.well-known/agent-skills/index.json with skills, URLs, and digests.",
    webMcp: "Expose safe browser actions with document.modelContext and JSON Schemas.",
    x402: "Return a machine-readable HTTP 402 payment requirement for payable routes.",
    mpp: "Describe payable OpenAPI operations with x-payment-info and MPP settlement metadata.",
    ucp: "Publish /.well-known/ucp with protocol version, services, capabilities, and endpoints.",
    acp: "Publish /.well-known/acp.json so agents can discover commerce services and transports.",
    ap2: "Publish the AP2 discovery metadata when your commerce flow supports it.",
  };
  function readinessCopy(itemOrKey) {
    var key = asText(itemOrKey) !== null ? itemOrKey : itemOrKey && itemOrKey.key;
    var label = (itemOrKey && itemOrKey.label) || key || "check"; // the worker ships label on both items and nextActions entries
    return { label: label, fix: READINESS_FIX[key] || "Inspect this surface and publish the expected machine-readable contract." };
  }

  function readinessStatus(item) {
    if (item.status === "pass") return { text: "pass", kind: "ok" };
    if (item.notApplicable) return { text: "n/a", kind: "off" };
    if (item.status === "neutral") return { text: "optional", kind: "off" };
    if (item.status === "unknown") return { text: "unknown", kind: "warn" };
    return { text: "fix", kind: "warn" };
  }

  function readinessPolicy(bot) {
    var rows = (data.terms && data.terms.scoreboard) || [];
    return (
      rows.filter((r) => {
        return r.ua === bot.key;
      })[0] || null
    );
  }

  function readinessBotState(bot) {
    if (bot.error) return { text: "unknown", kind: "warn" };
    // A challenge Clef inferred from the body says so, with its probability:
    // the regex reads a vendor's own marker, and this one is a judgment.
    if (bot.challenge) return { text: bot.wall && bot.wall.p != null ? "wall (Clef " + bot.wall.p.toFixed(2) + ")" : "challenge", kind: "warn" };
    if (bot.blocked) return { text: (bot.status || "blocked") + " blocked", kind: "warn" };
    if (bot.status >= 200 && bot.status < 400) return { text: bot.status + " " + (bot.contentType || "readable"), kind: "ok" };
    return { text: bot.status || "unknown", kind: "warn" };
  }

  function readinessProjection(readiness) {
    // same CF_MAP + cfObserved the Delta view uses, so "improvable here" means exactly
    // "not observed by any of this key's checks" in both places. The primary check
    // (checks[0]) is the one whose score we project adding.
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

  // Copy feedback changes the button's own text, which a screen reader doesn't
  // reliably announce (a button's children are presentational). This region,
  // in the DOM before any copy, says it again for them. lens-tools.js writes
  // here too. A repeat gets a no-break space, since VoiceOver skips a message
  // identical to the last (Modern Web Guidance, copy-button, 2026-11-20).
  var copyStatus = document.createElement("span");
  copyStatus.id = "lx-copy-status";
  copyStatus.setAttribute("role", "status");
  Object.assign(copyStatus.style, { position: "absolute", width: "1px", height: "1px", overflow: "hidden", clipPath: "inset(50%)", whiteSpace: "nowrap" });
  document.body.appendChild(copyStatus);
  function copyText(text, button) {
    var say = (msg) => {
      copyStatus.textContent = copyStatus.textContent === msg ? msg + "\u00A0" : msg;
      if (!button) return;
      var old = button.textContent;
      button.textContent = msg;
      setTimeout(() => {
        button.textContent = old;
      }, 1400);
    };
    var done = () => say("Copied");
    if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(text).then(done, () => say("Copy failed"));
    else {
      var ta = document.createElement("textarea");
      ta.value = text;
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      try {
        document.execCommand("copy");
        done();
      } catch (e) {
        // execCommand throws where clipboard access is blocked; done() never runs, so the button keeps its label.
      }
      ta.remove();
    }
  }

  function bindReadinessActions() {
    [].forEach.call(machineBody.querySelectorAll(".lx-copy-fix"), (button) => {
      button.addEventListener("click", () => {
        copyText(button.getAttribute("data-fix") || "", button);
      });
    });
    var all = machineBody.querySelector(".lx-copy-all");
    if (all)
      all.addEventListener("click", () => {
        var fixes = [].map.call(machineBody.querySelectorAll(".lx-readiness-check[data-status='fail']"), (row) => {
          return "- " + row.getAttribute("data-label") + ": " + row.getAttribute("data-fix");
        });
        copyText("Lens readiness fixes for " + (data.finalUrl || data.url) + "\n\n" + fixes.join("\n"), all);
      });
  }

  function readinessSource(index, title, value, caption, details, state) {
    return (
      '<div class="lx-composite-source ' +
      esc(state || "") +
      '">' +
      '<div class="lx-composite-source-top"><span>0' +
      index +
      "</span><b>" +
      title +
      "</b><strong>" +
      value +
      "</strong></div>" +
      '<div class="lx-composite-caption">' +
      caption +
      "</div>" +
      (details && details.length
        ? "<ul>" +
          details
            .map((detail) => {
              return "<li>" + detail + "</li>";
            })
            .join("") +
          "</ul>"
        : "") +
      "</div>"
    );
  }

  function compositeReadiness(r) {
    var field = r.field || {};
    var fieldScore = Number.isFinite(field.overall) ? field.overall : null;
    var cfScore = cloudflareData && cloudflareData.available && Number.isFinite(cloudflareData.score) ? cloudflareData.score : null;
    var recovery = readerData && readerData.ok && readerData.recovery;
    var recoveryScore = recovery && Number.isFinite(recovery.overall) ? recovery.overall : null;
    var complete = cfScore != null && fieldScore != null && recoveryScore != null;
    var overall = complete ? Math.round((cfScore + fieldScore + recoveryScore) / 3) : null;

    var cloudflareValue = cloudflareBusy ? "checking…" : cfScore == null ? "—" : esc(cfScore) + "<span>/100</span>";
    var cloudflareCaption = cloudflareBusy
      ? "Asking Cloudflare's public scanner for its independent standards level."
      : cfScore == null
        ? esc((cloudflareData && cloudflareData.error) || "Cloudflare's independent score is unavailable.")
        : '<a href="' +
          esc(cloudflareData.sourceUrl || "https://isitagentready.com/") +
          '" rel="noopener">Cloudflare Agent Readiness</a> · Level ' +
          esc(cloudflareData.level) +
          "/5" +
          (cloudflareData.levelName ? " · " + esc(cloudflareData.levelName) : "");
    var fieldDetails = (field.components || []).map((component) => {
      return "<b>" + esc(component.label) + ":</b> " + (Number.isFinite(component.score) ? esc(component.score) + "/100" : "unknown");
    });
    var recoveryDetails = recovery
      ? (recovery.checks || []).map((check) => {
          return (check.pass ? "&#10003; " : "&#10005; ") + esc(check.label);
        })
      : [];

    var sources =
      '<div class="lx-composite-sources">' +
      readinessSource(
        1,
        "Cloudflare standards",
        cloudflareValue,
        cloudflareCaption,
        [],
        cloudflareBusy ? "is-waiting" : cfScore == null ? "is-missing" : "is-ready",
      ) +
      readinessSource(
        2,
        "Lens field evidence",
        fieldScore == null ? "—" : esc(fieldScore) + "<span>/100</span>",
        "Observed here: an identified fetch, six named bot samples, a usable body, and a machine door.",
        fieldDetails,
        fieldScore == null ? "is-missing" : "is-ready",
      ) +
      readinessSource(
        3,
        "Readability content recovery",
        readerBusy ? "extracting…" : recoveryScore == null ? "—" : esc(recoveryScore) + "<span>/100</span>",
        readerBusy
          ? "Readability is re-reading the page in the separate Reader Worker."
          : recoveryScore == null
            ? esc((readerData && readerData.error) || "The extraction result is unavailable.")
            : 'Lens’s transparent checks over <a href="https://github.com/mozilla/readability" rel="noopener">Readability</a> output; Readability does not publish this score.',
        recoveryDetails,
        readerBusy ? "is-waiting" : recoveryScore == null ? "is-missing" : "is-ready",
      ) +
      "</div>";
    var formula =
      '<div class="lx-composite-formula"><b>' +
      (cfScore == null ? "?" : esc(cfScore)) +
      "</b> + <b>" +
      (fieldScore == null ? "?" : esc(fieldScore)) +
      "</b> + <b>" +
      (recoveryScore == null ? "?" : esc(recoveryScore)) +
      "</b> <span>÷ 3</span> = <strong>" +
      (overall == null ? "unfinished" : esc(overall) + "/100") +
      "</strong></div>";
    var hero =
      '<div class="lx-readiness-hero lx-composite-hero"><div class="lx-readiness-number">' +
      (overall == null ? "—" : esc(overall)) +
      "<span>/100</span></div>" +
      '<div><div class="lx-readiness-kicker">Composite agent access</div><div class="lx-readiness-level"><b>' +
      (complete ? "Three independent views agree to make this number." : "Waiting for all three independent views.") +
      "</b></div>" +
      '<div class="lx-cap">Equal thirds. If one source fails, the score stays unfinished.</div></div></div>';
    return hero + sources + formula;
  }

  // The need-weighted read (worker: lens-need.ts). Same evidence as the mirror
  // below, reweighed by which surfaces this site actually serves, so a blog is
  // never sent off to build OAuth and an emerging door is worth what it is.
  function needReadiness(need) {
    if (!need) return "";
    var state = (c) => {
      return c.status === "pass"
        ? badge("pass", "ok")
        : c.status === "neutral"
          ? badge("not measured", "off")
          : c.status === "partial"
            ? badge(Math.round(c.credit * 100) + "%", "warn")
            : badge(c.status === "unknown" ? "unknown" : "fix", "warn");
    };
    var rows = (checks) => {
      return (
        '<div class="lx-readiness-checks">' +
        checks
          .map((c) => {
            return (
              '<div class="lx-readiness-check" data-status="' +
              esc(c.status) +
              '"><div class="lx-readiness-check-top"><b>' +
              glossify(esc(c.label)) +
              "</b>" +
              state(c) +
              '</div><div class="lx-readiness-detail">' +
              glossify(esc(c.detail || "")) +
              "</div></div>"
            );
          })
          .join("") +
        "</div>"
      );
    };
    var e = need.essential,
      rc = need.recommended,
      b = need.bonus;
    var pools =
      '<div class="lx-readiness-cats">' +
      '<div class="lx-readiness-cat"><div><b>Essential</b><span>' +
      e.passing +
      "/" +
      e.total +
      "</span></div><strong>" +
      esc(e.earned) +
      "<span>/" +
      esc(e.available) +
      "</span></strong></div>" +
      '<div class="lx-readiness-cat' +
      (rc.total ? "" : " is-skipped") +
      '"><div><b>Recommended here</b><span>' +
      (rc.total ? rc.passing + "/" + rc.total : "none apply") +
      "</span></div><strong>" +
      (rc.total ? esc(rc.earned) + "<span>/" + esc(rc.available) + "</span>" : "—") +
      "</strong></div>" +
      '<div class="lx-readiness-cat"><div><b>Emerging doors</b><span>' +
      b.signals.length +
      " present</span></div><strong>+" +
      esc(b.points) +
      "<span>/" +
      esc(b.cap) +
      "</span></strong></div>" +
      "</div>";
    var surfaces =
      '<ul class="lx-why">' +
      need.surfaces
        .map((s) => {
          return "<li>" + (s.applies ? "&#10003; " : "&#8211; ") + "<b>" + esc(s.label) + "</b>: " + esc(s.why) + "</li>";
        })
        .join("") +
      "</ul>";
    var past = (need.beyondNeed || []).concat(need.skip || []);
    var pastHtml = past.length
      ? '<div class="lx-next-actions lx-need-skip">' +
        past
          .map((p) => {
            return "<div><b>" + esc(p.label) + "</b><span>" + esc(p.why) + "</span></div>";
          })
          .join("") +
        "</div>"
      : '<div class="lx-none">Nothing here is built past need.</div>';
    var head =
      '<div class="lx-local-mirror"><b>' +
      (need.overall == null ? "—" : esc(need.overall)) +
      '/100</b> <span>need-weighted, after <a href="' +
      esc(need.source.url) +
      '" rel="noopener">' +
      esc(need.source.name) +
      "</a> (checked " +
      esc(need.source.checked) +
      ")</span></div>";
    return (
      section(
        "What this site needs",
        {
          text:
            need.surfaces.filter((s) => {
              return s.applies;
            }).length + " surfaces",
        },
        need.scoringNote,
        head + pools + surfaces + rows(e.checks.concat(rc.checks)),
      ) +
      section(
        "Past need",
        { text: past.length + " items" },
        "Doors this site lacks and has no reason to build, and doors it built that buy little. Build each one for a reader you can name.",
        pastHtml,
      )
    );
  }

  function lensReadiness() {
    var r = data.readiness;
    if (!r) return '<div class="lx-empty">Readiness checks were unavailable for this origin.</div>';
    var skipped = Object.create(null);
    ((r.need && r.need.skip) || []).forEach((s) => {
      skipped[s.key] = s.why;
    });
    var levelKind = r.level >= 5 ? "ok" : r.level >= 3 ? "" : "warn";
    var projection = readinessProjection(r);
    var score = compositeReadiness(r);

    var cats =
      '<div class="lx-readiness-cats">' +
      (r.categories || [])
        .map((c) => {
          var skipped = c.total === 0 && c.checkCount > 0;
          return (
            '<div class="lx-readiness-cat' +
            (skipped ? " is-skipped" : "") +
            '"><div><b>' +
            esc(c.label) +
            "</b><span>" +
            (c.countInScore ? c.passed + "/" + c.total : "optional") +
            "</span></div><strong>" +
            (skipped ? "—" : c.score) +
            "</strong></div>"
          );
        })
        .join("") +
      "</div>";

    var checks = Object.keys(r.checks || {}).map((key) => {
      return r.checks[key];
    });
    var checkHtml =
      '<div class="lx-readiness-checks">' +
      checks
        .map((item, i) => {
          var state = readinessStatus(item);
          var copy = readinessCopy(item);
          var fix = copy.fix;
          // A fail the need read calls unnecessary keeps its row (the mirror is the
          // mirror) but says so, and stays off the Copy all fixes brief.
          if ((item.status === "fail" || item.status === "unknown") && skipped[item.key]) {
            return (
              '<div class="lx-readiness-check" data-status="skip" data-label="' +
              esc(copy.label) +
              '"><div class="lx-readiness-check-top"><b>' +
              glossify(esc(copy.label)) +
              "</b>" +
              badge("not needed here", "off") +
              '</div><div class="lx-readiness-detail">' +
              glossify(esc(item.detail || "")) +
              '</div><div class="lx-readiness-consume">Skip it: ' +
              esc(skipped[item.key]) +
              "</div></div>"
            );
          }
          var consume = CONSUMPTION[item.key] ? '<div class="lx-readiness-consume">Who reads it: ' + glossify(esc(CONSUMPTION[item.key])) + "</div>" : "";
          // Glossify the VISIBLE strings only. data-label and data-fix stay plain:
          // one is an attribute, the other is what the Copy fix button puts on the
          // clipboard, and neither should carry markup.
          return (
            '<div class="lx-readiness-check" data-status="' +
            esc(item.status) +
            '" data-label="' +
            esc(copy.label) +
            '" data-fix="' +
            esc(fix) +
            '"><div class="lx-readiness-check-top"><b id="lx-check-' +
            i +
            '">' +
            glossify(esc(copy.label)) +
            "</b>" +
            badge(state.text, state.kind) +
            '</div><div class="lx-readiness-detail">' +
            glossify(esc(item.detail || "")) +
            "</div>" +
            consume +
            (item.status === "fail"
              ? '<div class="lx-readiness-fix"><span>' +
                glossify(esc(fix)) +
                // Every failing check renders one, so "Copy fix" alone named a dozen
                // identical buttons for a screen reader. aria-labelledby joins the
                // button's own visible text to its row's heading ("Copy fix
                // robots.txt"), and still reads "Copied robots.txt" while confirming.
                '</span><button class="lx-copy-fix" type="button" id="lx-fix-' +
                i +
                '" aria-labelledby="lx-fix-' +
                i +
                " lx-check-" +
                i +
                '" data-fix="' +
                esc(fix) +
                '">Copy fix</button></div>'
              : "") +
            "</div>"
          );
        })
        .join("") +
      "</div>";

    var bots = r.botViews || [];
    // A control got in, so a crawler refusal on this origin is about the NAME.
    // With every control refused, the instrument never got through and no row
    // here is evidence about user-agent policy.
    var controlIn = bots.some((b) => {
      return b.role === "control" && b.status >= 200 && b.status < 400 && !b.blocked && !b.challenge;
    });
    var anyControl = bots.some((b) => {
      return b.role === "control";
    });
    var botHtml = bots.length
      ? (anyControl && !controlIn
          ? '<div class="lx-bot-caveat">No control identity got a readable response, so every row below reports this origin refusing <em>us</em> rather than refusing a crawler by name. Read them as unmeasured.</div>'
          : "") +
        '<table class="lx-bot-matrix"><tr><th>identity</th><th>robots policy</th><th>sampled GET</th><th>what this enables</th></tr>' +
        bots
          .map((bot) => {
            var isControl = bot.role === "control";
            // robots.txt governs crawlers. Grading a browser against it invents a
            // verdict, so a control shows the dash it has earned.
            var policy = isControl ? null : readinessPolicy(bot);
            var actual = readinessBotState(bot);
            var implication = isControl
              ? bot.blocked
                ? "Control refused. This origin turns away more than crawlers."
                : "Control admitted. A refusal below is about the name it was given."
              : bot.blocked
                ? "This identity may not retrieve the route."
                : policy && policy.verdict === "block"
                  ? "Robots asks it not to read; the sampled response is not enforcement."
                  : bot.status >= 200 && bot.status < 400
                    ? "It can retrieve this response; parsing and action are separate."
                    : "Access is uncertain from this sample.";
            return (
              "<tr" +
              (isControl ? ' class="control"' : "") +
              '><td class="ua"><b>' +
              esc(bot.label) +
              "</b>" +
              (isControl ? '<span class="tag">control</span>' : "") +
              '<br><span class="who">' +
              esc(bot.owner) +
              "</span></td><td>" +
              (isControl
                ? '<span class="na">n/a</span>'
                : badge(policy ? policy.verdict : "not scored", policy && policy.verdict === "allow" ? "ok" : "warn")) +
              "</td><td>" +
              badge(actual.text, actual.kind) +
              '</td><td class="rule">' +
              esc(implication) +
              "</td></tr>"
            );
          })
          .join("") +
        "</table>"
      : '<div class="lx-none">Bot identity samples were unavailable.</div>';

    var gaps: any[] = [];
    var c = r.checks || {};
    if (c.markdownNegotiation && c.markdownNegotiation.status !== "pass")
      gaps.push("Agents pay the HTML/token tax because this URL does not negotiate a clean machine representation.");
    if (data.structured && !(data.structured.jsonld || []).length && c.apiCatalog && c.apiCatalog.status !== "pass")
      gaps.push("A machine can read the page, but it has no stable entity graph or declared action catalog to validate.");
    if (data.agent && data.agent.strategy && !data.agent.strategy.action.length)
      gaps.push("Reading is possible; acting is not declared. An agent must drive the human page and guess at side effects.");
    if (!gaps.length) gaps.push("The main access surfaces are published. Inspect the individual checks for the remaining edge cases and bot-specific policy.");
    var gapHtml =
      '<ul class="lx-why">' +
      gaps
        .map((g) => {
          return "<li>" + esc(g) + "</li>";
        })
        .join("") +
      "</ul>";
    var nextActions = (r.nextActions || []).filter((a) => {
      return !skipped[a.key];
    });
    var next = nextActions.length
      ? '<div class="lx-next-actions">' +
        nextActions
          .map((a) => {
            var copy = readinessCopy(a);
            return "<div><b>" + esc(copy.label) + "</b><span>" + esc(copy.fix) + "</span></div>";
          })
          .join("") +
        "</div>"
      : '<div class="lx-none">No scored fixes are waiting.</div>';
    // The level is capped when one signal outruns the breadth of the score, and
    // the cap has to be VISIBLE or the two numbers beside each other read as a
    // contradiction. The worker ships `levelNote` on exactly those scans; the
    // SSR floor renders it as a title on the badge, and this is the same fact
    // for the ~everyone who has JavaScript.
    var levelWhy = r.levelNote ? '<div class="lx-level-note">' + esc(r.levelNote) + "</div>" : "";
    var localMirror =
      '<div class="lx-local-mirror"><b>' +
      esc(r.overall) +
      "/100</b> " +
      badge("Level " + r.level, levelKind) +
      " <span>" +
      esc(r.levelName) +
      "</span></div>" +
      levelWhy +
      cats;
    if (projection)
      localMirror +=
        '<div class="lx-projection"><b>Local standards projection:</b> ' +
        esc(projection.score + "/100 if you add " + projection.labels.join(", ") + ".") +
        " <span>illustrative; the origin has not changed.</span></div>";
    return (
      score +
      needReadiness(r.need) +
      section("Local standards mirror", null, "The detailed checklist mirrors Cloudflare's public rubric for inspection and fixes.", localMirror) +
      section("The access gap", { text: "human vs bot" }, "A browser can render a page even when an agent cannot establish what it may read or do.", gapHtml) +
      section(
        "Bot views",
        { text: bots.length + " sampled" },
        "Read-only GETs, one per identity, reporting what each one is served. The control rows are a browser and curl: a crawler 403 is not user-agent policy until a control proves the door opens at all.",
        botHtml,
      ) +
      section(
        "Checks and fixes",
        null,
        "Every failed check has a concrete next move. Copy the complete implementation brief into your coding agent.",
        '<button class="lx-copy-all" type="button">Copy all fixes</button>' + next + checkHtml,
      )
    );
  }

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
    if (machineTop) machineTop.innerHTML = data && view === "machine" ? verdictStrip() + agentTrace() + machineBrief() : "";
    if (!data) {
      return;
    }
    // own-property lookup: `lens` comes off the tab strip and the URL, and a bare
    // object literal still inherits Object.prototype, so lens="toString" or
    // "constructor" resolves to a truthy inherited function that the || never
    // sees and fn() then calls. Nothing dangerous comes back, just "[object
    // Object]" where a lens should be — but the fallback exists precisely so an
    // unknown lens name lands on lensAnatomy, and inheritance quietly voids it.
    var LENS_FN = Object.create(null);
    LENS_FN.readiness = lensReadiness;
    LENS_FN.anatomy = lensAnatomy;
    LENS_FN.reader = lensReader;
    LENS_FN.wire = lensWire;
    LENS_FN.structured = lensStructured;
    LENS_FN.ai = lensAI;
    LENS_FN.terms = lensTerms;
    LENS_FN.discovery = lensDiscovery;
    LENS_FN.tools = lensTools;
    LENS_FN.nlweb = lensNlweb;
    LENS_FN.markdown = lensMarkdownTab;
    var candidate = Object.prototype.hasOwnProperty.call(LENS_FN, lens) ? LENS_FN[lens] : null;
    // Capability probe on a caller-supplied callback, not a parsed value.
    // oxlint-disable-next-line no-restricted-syntax
    var fn = typeof candidate === "function" ? candidate : lensAnatomy;
    var body = view === "machine" ? lensFocus() + fn() : view === "delta" ? deltaView() : fn();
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
    if (lens === "readiness") bindReadinessActions();
    var readerBtn = machineBody.querySelector("#lx-reader-run");
    if (readerBtn) readerBtn.addEventListener("click", runReader);
    var wireBtn = machineBody.querySelector("#lx-wire-run");
    if (wireBtn) wireBtn.addEventListener("click", runWire);
    var toolsBtn = machineBody.querySelector("#lx-tools-run");
    if (toolsBtn) toolsBtn.addEventListener("click", runTools);
    var nlwebForm = machineBody.querySelector("#lx-nlweb-form");
    if (nlwebForm) {
      nlwebForm.addEventListener("submit", (e) => {
        e.preventDefault();
        runNlweb();
      });
    } else {
      var nlwebBtn = machineBody.querySelector("#lx-nlweb-run");
      if (nlwebBtn) nlwebBtn.addEventListener("click", runNlweb);
    }
    var mdBtn = machineBody.querySelector("#lx-md-run");
    if (mdBtn) mdBtn.addEventListener("click", runMarkdown);
    // The catalogue's controls are real nodes rather than markup, because they
    // carry a stranger's tool names and enum labels. Built after the pane's HTML
    // lands, exactly like bindCounterfactuals.
    if (lens === "tools" && window.LensTools) window.LensTools.bind(machineBody, toolsData, renderMachine);
    // Same reason as the line above: the result rows carry a stranger's strings
    // and are built as nodes after the pane's HTML lands.
    if (lens === "nlweb" && window.LensNlweb) window.LensNlweb.bind(machineBody);
    // And again: every content-type and byte count in the replay table came off
    // somebody else's server.
    if (lens === "markdown" && window.LensMarkdown) window.LensMarkdown.bind(machineBody);
    // The strip sits in machineTop in Machine view and inside the body in every
    // other one, so look in both rather than in whichever was true last week.
    var scoreBtn = machineBody.querySelector(".lx-verdict-score") || (machineTop && machineTop.querySelector(".lx-verdict-score"));
    if (scoreBtn)
      scoreBtn.addEventListener("click", () => {
        setLens("readiness");
      });
    if (lens === "readiness" && view !== "delta") setTimeout(ensureReadinessSources, 0);
  }

  // The Reader lens. Unlike the other six it is not a projection of the scan
  // already in hand: it needs a SECOND read, by a different engine, in a
  // different Worker (/lens/read, lens-reader/). So this renders one of three
  // states — the opt-in, the spinner, the result — and the module that draws the
  // result loads lazily, exactly like lens-browser.js.
  //
  // It remains opt-in on its own tab. Agent-ready? also asks for it automatically,
  // because Readability's independent extraction is one named third of that score.
  function lensReader() {
    if (window.LensReader) return window.LensReader.mount(readerData, readerBusy, data);
    // Pre-module fallback. It has to be self-contained: the module may never
    // arrive (offline, blocked), and a bare empty pane would read as a bug.
    return section(
      "Reader's guess",
      { text: "not run" },
      "A third-party extractor's opinion of this page, from its own Worker.",
      '<div class="lx-reader-intro">Readability (Apache-2.0, mozilla/readability) guesses which part of the document is the article and throws the rest away. ' +
        "The Raw response tab is what the server actually sent. The interesting number is the gap." +
        '<button class="lx-browser-run" type="button" id="lx-reader-run">Run the extractor</button></div>',
    );
  }

  // The five lazy tabs (Reader, Wire, Tools, NLWeb, Markdown) share one shape:
  // mark the tab busy, load its island once, run it for the scan on screen, and
  // drop any reply that lands after the next scan, so site A's result never
  // paints over site B's. A wire trace takes long enough that a second URL
  // mid-run is the normal case. Each caller supplies only what differs: which
  // island, how to start it, and what a reply or a failure leaves behind.
  // `current` is an extra check on top of the URL (NLWeb's question). A reply
  // it rejects still releases the busy flag it set, then asks again for what is
  // current: lens_run_tab writes a new question mid-flight and its starter no-ops
  // while busy, so dropping the reply left the tab "asking…" until the next scan.
  function runLazyTab(t: {
    island: "LensReader" | "LensWire" | "LensTools" | "LensNlweb" | "LensMarkdown";
    src: string;
    setBusy: (busy: boolean) => void;
    start: (run: (...args: any[]) => any, targetUrl: string, done: (json: any) => void, failed: () => void) => void;
    done: (json: any) => void;
    failed?: () => void;
    current?: { holds: () => boolean; rerun: () => void };
    status?: boolean;
  }) {
    var targetUrl = data.finalUrl || data.url;
    var sameScan = () => !!data && (data.finalUrl || data.url) === targetUrl;
    function stop() {
      t.setBusy(false);
      renderMachine();
    }
    // false when the reply is someone else's to paint. The next scan reset every
    // busy flag (clearScanResults) and owns them now, so leave those alone.
    function settled() {
      if (!sameScan()) return false;
      t.setBusy(false);
      if (!t.current || t.current.holds()) return true;
      t.current.rerun();
      return false;
    }
    t.setBusy(true);
    renderMachine();
    function loaded() {
      if (!sameScan()) return;
      var island = window[t.island];
      var run = island && island.run;
      if (!run) return stop();
      t.start(
        run,
        targetUrl,
        (json) => {
          if (!settled()) return;
          t.done(json);
          renderMachine();
          if (t.status) renderStatus();
        },
        () => {
          if (!settled()) return;
          if (t.failed) t.failed();
          renderMachine();
        },
      );
    }
    if (window[t.island]) return loaded();
    var script = document.createElement("script");
    script.src = t.src;
    script.onload = loaded;
    script.onerror = () => {
      if (sameScan()) stop();
    };
    document.head.appendChild(script);
  }

  function runReader() {
    if (readerBusy || !data) return;
    runLazyTab({
      island: "LensReader",
      src: "/lens-reader.js?v=1",
      setBusy: (b) => (readerBusy = b),
      start: (run, _url, done, failed) => run(data, done, failed),
      done: (json) => (readerData = json),
      status: true,
    });
  }

  // The Wire lens. Same three-state shape as Reader and the same lazy module,
  // for a different reason: Reader costs a second FETCH, this costs a browser
  // INSTANCE out of an allowance of ten minutes a day for the whole account. So
  // it is opt-in on its own tab and, unlike Reader, nothing else runs it
  // automatically — Agent-ready? deliberately does not pull it in, because a
  // score that quietly spends the site's browser budget every time somebody
  // opens a tab is a score nobody can afford to look at.
  function lensWire() {
    if (window.LensWire) return window.LensWire.mount(wireData, wireBusy, data);
    // Pre-module fallback, self-contained because the module may never arrive.
    return section(
      "What it costs",
      { text: "not run" },
      "Every request the page actually makes, and who receives them.",
      '<div class="lx-wire-intro">Every other lens reads the document. This one records the load: each request the page ' +
        "fires, its bytes on the wire, and which host got it." +
        '<button class="lx-browser-run" type="button" id="lx-wire-run">Record the load</button></div>',
    );
  }

  function runWire() {
    if (wireBusy || !data) return;
    runLazyTab({
      island: "LensWire",
      src: "/lens-wire.js?v=1",
      setBusy: (b) => (wireBusy = b),
      start: (run, _url, done, failed) => run(data, done, failed),
      done: (json) => (wireData = json),
      status: true,
    });
  }

  // The Tools lens. Opt-in like Reader and Wire, and for the same reason: every
  // run is a real POST to somebody else's server, so it happens when a visitor
  // asks for it rather than on every scan.
  // The OTHER catalogue, and the reason it sits under this tab rather than under
  // "What it costs" where its data is fetched: both answer "what does this site
  // let an agent do". They just come from different places. /mcp is a SERVER
  // catalogue anything can POST to; these are tools the page registers into
  // document.modelContext with its own JavaScript, so nothing you can fetch will
  // ever reveal them and an origin whose whole agent surface is browser-local
  // reads as having none. Seeing them means running the page, which is what the
  // Wire tab's CDP session already does.
  function webmcpSection() {
    var w = wireData && wireData.webmcp;
    var head = "Tools the PAGE registers";
    if (!wireData) {
      return section(
        head,
        { text: "not read" },
        "Browser-local tools only exist once the page has run.",
        '<div class="lx-wmcp-intro">A site can hand an agent tools that live in the document rather than on the server. ' +
          "Reading them means rendering the page, so this fills in when you run <b>What it costs</b>.</div>",
      );
    }
    // The engine is a CONTROL. Browser Run renders in Chrome 128, which predates
    // WebMCP entirely, so it cannot see a catalogue on ANY origin. Reporting that
    // as "this site has no tools" would be the same false negative the bot-view
    // controls exist to prevent, and on a far more confident-looking number.
    if (w && w.supported === false) {
      return section(
        head,
        { text: "unmeasurable" },
        "The rendering engine has no WebMCP, so no catalogue could be read.",
        '<div class="lx-wmcp-intro">This says <b>nothing</b> about whether the site registers tools. ' +
          'The render happened in <span class="lx-wmcp-k">' +
          esc(w.engine || "an engine that does not implement it") +
          "</span>, which has no <code>document.modelContext</code> to ask.</div>",
      );
    }
    if (!w || w.present === null) {
      return section(
        head,
        { text: "unreadable" },
        "The render happened; the catalogue could not be read.",
        '<div class="lx-wmcp-intro">' +
          (w && w.error ? esc(w.error) : "The probe did not return a catalogue.") +
          " This says nothing about whether the site has tools.</div>",
      );
    }
    if (!w.present) {
      return section(
        head,
        { text: "none" },
        "The page ran and registered no browser-local tools.",
        '<div class="lx-wmcp-intro">Its agent surface, if any, is whatever the server publishes above.</div>',
      );
    }
    // Read-vs-write is the most a visitor CAN be told: Chrome carries one of
    // MCP's five annotations across registration. A tool that stated nothing is
    // its own column rather than being counted as safe.
    var split =
      '<div class="lx-wmcp-intro"><b>' +
      w.count +
      "</b> tool" +
      (w.count === 1 ? "" : "s") +
      " registered into <code>document.modelContext</code>" +
      " \u00b7 <b>" +
      (w.read || 0) +
      "</b> read \u00b7 <b>" +
      (w.write || 0) +
      "</b> write" +
      (w.unstated ? " \u00b7 <b>" + w.unstated + "</b> unstated" : "") +
      (w.truncated ? " (list truncated)" : "") +
      '<br><span class="lx-wmcp-k">Chrome keeps only <code>readOnlyHint</code> across registration, so read-versus-write is the whole safety story a page can tell your agent. ' +
      (w.unstated ? "An unstated tool has not claimed to be safe; it has said nothing." : "Every tool here stated one.") +
      "</span></div>";
    var rows = (w.tools || [])
      .map((t) => {
        var kind =
          t.readOnly === true
            ? '<span class="lx-wmcp-read">read</span>'
            : t.readOnly === false
              ? '<span class="lx-wmcp-write">write</span>'
              : '<span class="lx-wmcp-k">unstated</span>';
        var args = (t.params || [])
          .map((a) => {
            return "<code>" + esc(a.name) + (a.required ? "*" : "") + "</code>";
          })
          .join(" ");
        return (
          '<div class="lx-wmcp-row"><div><b>' +
          esc(t.name || "?") +
          "</b> " +
          kind +
          (t.untrustedContent === true ? ' <span class="lx-wmcp-k">untrusted content</span>' : "") +
          "</div>" +
          (t.description ? "<div>" + esc(t.description) + "</div>" : "") +
          (args ? '<div class="lx-wmcp-k">takes ' + args + "</div>" : '<div class="lx-wmcp-k">takes no arguments</div>') +
          "</div>"
        );
      })
      .join("");
    return section(head, { text: w.count + " live" }, "Read from the page itself, in a real browser. Never called.", split + rows);
  }

  function lensTools() {
    if (window.LensTools) return window.LensTools.render(toolsBusy ? { pending: true } : toolsData) + webmcpSection();
    return (
      section(
        "What it accepts",
        { text: "not run" },
        "Reads this origin's MCP catalogue and draws a form for every tool, from the argument schema the server publishes.",
        '<div class="lx-tools-intro"><b>An MCP tool list is an ABI.</b> A block explorer turns one into a form you can fill in, ' +
          "and <code>inputSchema</code> is the same artefact under another name." +
          '<button class="lx-browser-run" type="button" id="lx-tools-run">Read the catalogue</button></div>',
      ) + webmcpSection()
    );
  }

  function runTools() {
    if (toolsBusy || !data) return;
    runLazyTab({
      island: "LensTools",
      src: "/lens-tools.js?v=1",
      setBusy: (b) => (toolsBusy = b),
      start: (run, url, done, failed) => run(url, done, failed),
      done: (json) => (toolsData = json),
      failed: () => (toolsData = { ok: false, unreadable: true, error: "the catalogue request did not complete" }),
    });
  }

  // The NLWeb lens. Opt-in like Reader and Tools, and for a stronger reason than
  // either: a run is a real question put to somebody else's retrieval endpoint,
  // which costs them a lookup and, on an LLM-backed instance, a model call.
  function lensNlweb() {
    if (window.LensNlweb) return window.LensNlweb.render(nlwebBusy ? { pending: true } : nlwebData);
    return section(
      "What it answers",
      { text: "not run" },
      "Asks this origin's /ask endpoint one real question and grades the answer against NLWeb's result contract.",
      '<div class="lx-tools-intro"><b>Agent doors knocks. This walks through.</b> ' +
        "A door that answers 200 can still answer with nothing an agent can use." +
        '<button class="lx-browser-run" type="button" id="lx-nlweb-run">Ask it</button></div>',
    );
  }

  function runNlweb() {
    if (nlwebBusy || !data) return;
    // Read the box BEFORE the pane repaints into its pending state, or the
    // visitor's question is gone by the time the request is built.
    if (window.LensNlweb && window.LensNlweb._question) {
      nlwebQuery = window.LensNlweb._question(machineBody) || nlwebQuery;
    }
    var askedFor = nlwebQuery;
    runLazyTab({
      island: "LensNlweb",
      src: "/lens-nlweb.js?v=1",
      setBusy: (b) => (nlwebBusy = b),
      // a visitor may change the QUESTION as well as the URL while a request is
      // in flight, and a late reply must not be labelled with the new question
      current: { holds: () => askedFor === nlwebQuery, rerun: runNlweb },
      start: (run, url, done, failed) => run(url, askedFor, done, failed),
      done: (json) => (nlwebData = json),
      failed: () => (nlwebData = { ok: false, unreadable: true, error: "the /ask request did not complete" }),
    });
  }

  // The Markdown lens. Opt-in like the three above it, and metered like NLWeb
  // rather than like Tools: a run is ten plain requests for this one page,
  // which costs the origin bandwidth every time somebody clicks.
  function lensMarkdownTab() {
    if (window.LensMarkdown) return window.LensMarkdown.render(markdownBusy ? { pending: true } : markdownData);
    return section(
      "What agents get",
      { text: "not run" },
      "Replays the Accept header seven named agent clients actually send, and reports what each one got back.",
      '<div class="lx-tools-intro"><b>Agent doors knocks. This walks through.</b> ' +
        "An origin can flip its content-type for a bare <code>text/markdown</code> and still hand " +
        "the client you use HTML." +
        '<button class="lx-browser-run" type="button" id="lx-md-run">Check it</button></div>',
    );
  }

  function runMarkdown() {
    if (markdownBusy || !data) return;
    runLazyTab({
      island: "LensMarkdown",
      src: "/lens-markdown.js?v=1",
      setBusy: (b) => (markdownBusy = b),
      start: (run, url, done, failed) => run(url, done, failed),
      done: (json) => (markdownData = json),
      failed: () => (markdownData = { ok: false, unreadable: true, error: "the Markdown check did not complete" }),
    });
  }

  function runCloudflareScore() {
    if (cloudflareBusy || !data) return;
    var targetUrl = data.finalUrl || data.url;
    cloudflareBusy = true;
    renderMachine();
    fetch("/lens/fetch?mode=cloudflare&url=" + encodeURIComponent(targetUrl))
      .then((response) => {
        return response.json();
      })
      .then((json) => {
        if (!data || (data.finalUrl || data.url) !== targetUrl) return;
        cloudflareBusy = false;
        cloudflareData = json && json.ok ? json : { available: false, error: (json && json.error) || "Cloudflare's scanner is unavailable." };
        renderMachine();
      })
      .catch(() => {
        if (!data || (data.finalUrl || data.url) !== targetUrl) return;
        cloudflareBusy = false;
        cloudflareData = { available: false, error: "Cloudflare's scanner is unavailable." };
        renderMachine();
      });
  }

  function ensureReadinessSources() {
    if (!data || lens !== "readiness" || view === "delta") return;
    if (!cloudflareBusy && !cloudflareData) runCloudflareScore();
    if (!readerBusy && !readerData) runReader();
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

  function lensStructured() {
    var s = data.structured;
    if (!s) return '<div class="lx-empty">No HTML to parse for structured data.</div>';
    var out = "";

    var metaOrder = ["description", "keywords", "robots", "author", "generator", "viewport", "theme-color", "application-name"];
    out += section(
      "Meta tags",
      null,
      "The original machine-readable layer (1995). description + keywords were the first SEO surface.",
      kvTable(
        s.meta || {},
        metaOrder.concat(
          Object.keys(s.meta || {}).filter((k) => {
            return metaOrder.indexOf(k) < 0;
          }),
        ),
      ),
    );

    if (has(s.og)) {
      var card = '<div class="lx-ogcard">';
      if (s.og.image) card += '<img src="' + esc(s.og.image) + '" alt="">';
      card += '<div><div class="t">' + esc(s.og.title || s.title || "") + "</div>";
      if (s.og.description) card += '<div class="d">' + esc(s.og.description) + "</div>";
      card += '<div class="u">' + esc(s.og.url || data.finalUrl) + (s.og.type ? "  &middot;  " + esc(s.og.type) : "") + "</div></div></div>";
      out += section("Open Graph", { text: "og:", kind: "ok" }, "Facebook, 2010. What every link-preview bot reads to build a card.", card);
    } else {
      out += section("Open Graph", { text: "absent", kind: "off" }, "Facebook, 2010. What link-preview bots read.", '<div class="lx-none">no og: tags</div>');
    }
    if (has(s.twitter)) {
      out += section("Twitter Card", { text: "twitter:" }, "Twitter, 2012. A parallel preview vocabulary, mostly overlapping OG.", kvTable(s.twitter));
    }

    if (s.jsonld && s.jsonld.length) {
      var blocks = s.jsonld
        .map((b) => {
          if (b.valid) {
            var types =
              b.types && b.types.length
                ? '<div class="lx-tags">' +
                  b.types
                    .map((t) => {
                      return '<span class="lx-tag">' + esc(t) + "</span>";
                    })
                    .join("") +
                  "</div>"
                : "";
            return types + pre(b.json, true);
          }
          return '<div class="lx-badge warn">invalid JSON</div> ' + esc(b.error) + pre(b.raw, true);
        })
        .join('<div style="height:8px"></div>');
      out += section(
        "JSON-LD",
        { text: s.jsonld.length + " block" + (s.jsonld.length > 1 ? "s" : ""), kind: "ok" },
        "Schema.org as JSON, 2011 onward. The structured data Google reads for rich results, and the cleanest signal for any agent.",
        blocks,
      );
    } else {
      out += section(
        "JSON-LD",
        { text: "absent", kind: "off" },
        "Schema.org as JSON, 2011 onward. Google's rich-results format.",
        '<div class="lx-none">no JSON-LD blocks</div>',
      );
    }

    out += section(
      "Microdata",
      s.microdata && s.microdata.itemtypes.length ? { text: s.microdata.itemtypes.length + " types" } : { text: "absent", kind: "off" },
      "HTML microdata, 2009 W3C. Schema.org expressed inline as itemscope/itemprop attributes.",
      s.microdata && (s.microdata.itemtypes.length || s.microdata.props.length)
        ? tags(s.microdata.itemtypes) + (s.microdata.props.length ? '<div style="height:5px"></div>' + tags(s.microdata.props.slice(0, 40)) : "")
        : '<div class="lx-none">none</div>',
    );

    out += section(
      "RDFa",
      s.rdfa && s.rdfa.typeof.length ? { text: s.rdfa.typeof.length + " types" } : { text: "absent", kind: "off" },
      "RDFa, 2008 W3C. The semantic-web vision of embedding RDF triples in any tag.",
      s.rdfa && (s.rdfa.typeof.length || s.rdfa.properties.length)
        ? tags(s.rdfa.typeof) + (s.rdfa.properties.length ? '<div style="height:5px"></div>' + tags(s.rdfa.properties.slice(0, 40)) : "")
        : '<div class="lx-none">none</div>',
    );

    out += section(
      "Microformats",
      s.microformats && s.microformats.length ? { text: s.microformats.length + " classes" } : { text: "absent", kind: "off" },
      "microformats, 2005 IndieWeb. People and posts marked up in plain class names (h-card, h-entry).",
      tags(s.microformats),
    );

    return out;
  }

  // context economics: the same page priced per representation an agent could
  // ingest. The semantic web asked publishers to structure up front; LLMs pay
  // the difference per read instead — this table is that difference.
  function econSection() {
    var c = data.cost;
    if (!c || !c.tiers || !c.tiers.length) return "";
    var rate = (c.rates && c.rates[0]) || { model: "reference", usdPerMtok: 3 };
    var base = c.tiers[0];
    var rows =
      '<tr><th>representation</th><th class="num">size</th><th class="num">~tokens</th><th class="num">1 read</th><th class="num">1,000 reads</th><th></th></tr>';
    c.tiers.forEach((t) => {
      var usd = (t.tokens / 1e6) * rate.usdPerMtok;
      var mult = t !== base && t.tokens > 0 ? Math.round(base.tokens / t.tokens) : 0;
      rows +=
        "<tr><td>" +
        esc(t.label) +
        '<br><span class="who">' +
        esc(t.note) +
        '</span></td><td class="num">' +
        bytes(t.chars) +
        '</td><td class="num">' +
        fmtTok(t.tokens) +
        '</td><td class="num">' +
        fmtUsd(usd) +
        '</td><td class="num">' +
        fmtUsd(usd * 1000) +
        "</td><td>" +
        (mult > 1 ? '<span class="lx-mult">&times;' + mult + " cheaper</span>" : "") +
        "</td></tr>";
    });
    var summary = "";
    if (c.tiers.length > 1) {
      var cheapest = c.tiers[c.tiers.length - 1];
      var multAll = cheapest.tokens ? Math.round(base.tokens / cheapest.tokens) : 0;
      var per1k = fmtUsd((base.tokens / 1e6) * rate.usdPerMtok * 1000);
      summary =
        '<div class="lx-cap" style="margin-top:6px">' +
        (multAll > 1
          ? "A naive read pays &times;" +
            multAll +
            " what the " +
            esc(cheapest.label) +
            " costs. The semantic web asked publishers to do this work up front; models just pay the difference on every read. "
          : "") +
        "1,000 naive reads of this page &asymp; <b>" +
        per1k +
        '</b> of inference; the publisher collects $0.00 (<a href="/ledger">the ledger</a>).</div>';
    }
    var others = (c.rates || [])
      .slice(1)
      .map((r) => {
        return r.model + " $" + r.usdPerMtok;
      })
      .join(", ");
    return section(
      "Context economics",
      { text: "~" + fmtTok(base.tokens) + " tok" },
      "What reading this page costs a machine. Priced at " +
        rate.model +
        " input, $" +
        rate.usdPerMtok +
        "/Mtok (" +
        others +
        ", checked " +
        (c.checked || "") +
        "); tokens are " +
        c.tokenizer +
        ".",
      '<table class="lx-bots">' + rows + "</table>" + summary,
    );
  }

  function lensAI() {
    var out = econSection();
    var d = (data.ai && data.ai.directives) || {};
    var dir = {
      "llms.txt": data.ai && data.ai.llmsTxtPresent ? "present at /llms.txt" : "not found",
      "meta robots": d.metaRobots || "(none)",
      "X-Robots-Tag": d.xRobotsTag || "(none)",
      "robots.txt names AI crawlers": d.namesAiCrawlers ? "yes (GPTBot / ClaudeBot / etc.)" : "no",
    };
    out += section(
      "Crawler & model directives",
      null,
      "Today's frontier: llms.txt (2024) plus the AI-crawler controls sites are bolting onto robots rules.",
      kvTable(dir),
    );
    var md = data.ai && data.ai.markdown ? data.ai.markdown : "(no markdown: non-HTML or empty body)";
    out += section(
      "Markdown rendering",
      { text: bytes(md.length) },
      "Best-effort HTML to Markdown, roughly what a basic LLM scraper ingests. The clean signal under the markup.",
      pre(md, true),
    );
    return out;
  }

  // the Terms lens: whose bots may read this path, on what signals, at what
  // price, behind what wall. Everything shown is published policy plus what
  // happened to lens's own identified fetch — no user-agent dress-up.
  function lensTerms() {
    var t = data.terms;
    if (!t) return '<div class="lx-empty">No terms to read (the origin never answered the probes).</div>';
    var out = "";

    var TIERS = [
      { k: "open", label: "Open", sub: "no terms set" },
      { k: "signaled", label: "Signaled", sub: "asks, via robots" },
      { k: "enforced", label: "Enforced", sub: "blocks at the edge" },
      { k: "paid", label: "Paid", sub: "charges for access" },
    ];
    var strip =
      '<div class="lx-spectrum">' +
      TIERS.map((x) => {
        return '<div class="lx-spec' + (t.spectrum.tier === x.k ? " is-here" : "") + '"><b>' + x.label + "</b><span>" + x.sub + "</span></div>";
      }).join("") +
      "</div>";
    var why =
      '<ul class="lx-why">' +
      (t.spectrum.reasons || [])
        .map((r) => {
          return "<li>" + esc(r) + "</li>";
        })
        .join("") +
      "</ul>";
    out += section(
      "Where this site sits",
      { text: t.spectrum.tier, kind: t.spectrum.tier === "open" ? "ok" : t.spectrum.tier === "signaled" ? "" : "warn" },
      "Open to any bot, gated behind payment, or anywhere in between. The agentic web's actual terms of service.",
      strip + why,
    );

    var KIND = { search: "Search engines", train: "AI training crawlers", answers: "AI answer engines (live retrieval)" };
    var blocked = (t.scoreboard || []).filter((b) => {
      return b.verdict === "block";
    }).length;
    var rows = "<tr><th>crawler</th><th>runs it</th><th>verdict</th><th>why</th></tr>";
    var lastKind: any = null;
    (t.scoreboard || []).forEach((b) => {
      if (b.kind !== lastKind) {
        rows += '<tr class="lx-kindrow"><td colspan="4">' + KIND[b.kind] + "</td></tr>";
        lastKind = b.kind;
      }
      var badge, why2;
      if (t.robotsUnknown) {
        badge = '<span class="lx-badge warn">unknown</span>';
        why2 = "robots.txt unreachable: " + (t.robotsError || "no answer");
      } else if (!t.robotsPresent) {
        badge = '<span class="lx-badge off">no robots.txt</span>';
        why2 = "nothing to obey";
      } else if (b.verdict === "block") {
        badge = '<span class="lx-badge no">blocked</span>';
        why2 = (b.rule || "") + " (as " + b.matchedUa + ")";
      } else if (b.matchedUa && b.matchedUa !== "*") {
        badge = '<span class="lx-badge ok">allowed</span>';
        why2 = (b.rule || "no matching rule") + " (named as " + b.matchedUa + ")";
      } else if (b.matchedUa === "*") {
        badge = '<span class="lx-badge ok">allowed</span>';
        why2 = (b.rule || "no matching rule") + " (under *)";
      } else {
        badge = '<span class="lx-badge off">unmentioned</span>';
        why2 = "no group matches, so allowed by default";
      }
      rows +=
        '<tr><td class="ua">' +
        esc(b.ua) +
        "</td><td>" +
        esc(b.owner) +
        '<br><span class="who">' +
        esc(b.note) +
        "</span></td><td>" +
        badge +
        '</td><td class="rule">' +
        esc(why2) +
        "</td></tr>";
    });
    var sbBadge = t.robotsUnknown
      ? { text: "unknown", kind: "warn" }
      : !t.robotsPresent
        ? { text: "no robots.txt", kind: "off" }
        : blocked
          ? { text: blocked + " blocked", kind: "warn" }
          : { text: "all allowed", kind: "ok" };
    out += section(
      "The bot scoreboard",
      sbBadge,
      "robots.txt evaluated per crawler (RFC 9309 longest-match) for " + t.path + ". This is policy, not enforcement: obeying it is voluntary.",
      '<table class="lx-bots">' + rows + "</table>",
    );

    var sig;
    if (t.signals && t.signals.length) {
      sig = t.signals
        .map((s) => {
          var chips = ["search", "ai-input", "ai-train"]
            .map((k) => {
              var v = s.parsed[k];
              var kind = v === "yes" ? "ok" : v === "no" ? "no" : "off";
              return '<span class="lx-badge ' + kind + '">' + k + "=" + esc(v || "unset") + "</span>";
            })
            .join(" ");
          return (
            '<div style="margin:0 0 7px"><span class="lx-tag">User-agent: ' +
            esc(s.agents.join(", ")) +
            '</span><div style="height:4px"></div>' +
            chips +
            "</div>"
          );
        })
        .join("");
    } else {
      sig = '<div class="lx-none">no Content-Signal lines in robots.txt</div>';
    }
    out += section(
      "Content Signals",
      { text: t.signals && t.signals.length ? "declared" : "absent", kind: t.signals && t.signals.length ? "ok" : "off" },
      "contentsignals.org, 2025 (Cloudflare). Three consent bits a site can attach to a robots group: search, ai-input (grounding answers), ai-train.",
      sig,
    );

    var paid = t.paid || {};
    var paidInner = "";
    if (paid.http402)
      paidInner +=
        '<div class="lx-fallback-note">This URL answered <b>402 Payment Required</b>' +
        (paid.x402 ? " with an x402 envelope, a machine-readable invoice." : ".") +
        "</div>";
    if (paid.x402) paidInner += pre(paid.x402, true);
    if (has(paid.crawlerHeaders)) paidInner += kvTable(paid.crawlerHeaders);
    if (!paidInner)
      paidInner = '<div class="lx-none">no price signals: no 402, no pay-per-crawl headers. (Almost nobody sets these yet; that is the frontier.)</div>';
    out += section(
      "Price",
      { text: paid.http402 ? "402" : "free", kind: paid.http402 ? "warn" : "off" },
      "HTTP 402, Cloudflare pay-per-crawl headers, x402 envelopes: content gated behind machine payment.",
      paidInner,
    );

    var enf = t.enforcement || {};
    var enfInner;
    if (enf.challenged)
      enfInner =
        '<div class="lx-fallback-note">Our fetch hit a bot challenge (the &quot;verify you are human&quot; wall). The policy above is backed by active enforcement.</div>';
    else if (enf.blocked)
      enfInner =
        '<div class="lx-fallback-note">Our identified fetch was refused with HTTP ' +
        enf.status +
        ". Policy here is enforced, at least against bots that announce themselves.</div>";
    else enfInner = '<div class="lx-none">our identified fetch went through (HTTP ' + enf.status + "): no wall between the policy and the content</div>";
    enfInner +=
      '<div class="lx-cap" style="margin-top:6px">Honesty note: this enforcement verdict reports only what happened to AadharshBot\'s own signed fetch. The Readiness lens does send six representative crawler user-agents for read-only GET sampling (to observe response differences), but Lens never impersonates a bot to defeat a wall, and the scoreboard above reports published policy, not spoofed probes.</div>';
    out += section(
      "Enforcement",
      { text: enf.challenged ? "challenge" : enf.blocked ? "blocked" : "none seen", kind: enf.challenged || enf.blocked ? "warn" : "off" },
      "robots.txt is a request. Edges like Cloudflare can make it a wall.",
      enfInner,
    );

    // TDMRep. A manifest can grant as well as reserve (tdm-reservation 0 says
    // rights are NOT reserved), so the badge carries lensTdmrep's verdict for
    // this path rather than the file's presence. The raw rules stay below it.
    var tdm = t.tdmrep || {};
    var tdmBadge, tdmInner;
    if (!tdm.present) {
      tdmBadge = { text: "absent", kind: "off" };
      tdmInner = '<div class="lx-none">not present' + (tdm.invalid ? " (something answered at the path, but " + esc(tdm.invalid) + ")" : "") + "</div>";
    } else {
      var where = tdm.location ? ", by the rule at " + esc(tdm.location) : "";
      if (tdm.reserved === false) {
        tdmBadge = { text: "not reserved", kind: "ok" };
        tdmInner = '<div class="lx-fallback-note">TDM rights not reserved (mining permitted)' + where + ".</div>";
      } else if (tdm.reserved === true) {
        var pol =
          tdm.policy && /^https?:\/\//i.test(tdm.policy)
            ? ', with a <a href="' + esc(tdm.policy) + '" target="_blank" rel="noopener noreferrer">TDM policy</a>'
            : tdm.policy
              ? ", with a TDM policy: " + esc(tdm.policy)
              : "";
        tdmBadge = { text: "reserved", kind: "warn" };
        tdmInner = '<div class="lx-fallback-note">TDM rights reserved for this path' + where + pol + ".</div>";
      } else {
        tdmBadge = { text: "unset", kind: "off" };
        tdmInner = '<div class="lx-fallback-note">A manifest is published, with no rule for this path, so TDM reservation is unset.</div>';
      }
      tdmInner += pre(tdm.body, true);
    }
    out += section("TDM Reservation Protocol", tdmBadge, "W3C community spec: the EU text-and-data-mining opt-out, at /.well-known/tdmrep.json.", tdmInner);

    return out;
  }

  // agent doors: the action/read surfaces this origin exposes to machines,
  // and the verdict on which strategy the site picked (publish-for-agents vs
  // make-them-drive-the-human-page).
  function doorsSection() {
    var ag = data.agent;
    if (!ag) return "";
    var rows = "";
    function row(name, note, badge, kind, detail) {
      rows +=
        '<tr><td class="ua">' +
        esc(name) +
        "</td><td>" +
        esc(note) +
        '</td><td><span class="lx-badge ' +
        kind +
        '">' +
        esc(badge) +
        '</span></td><td class="rule">' +
        esc(detail || "") +
        "</td></tr>";
    }
    var mcp = ag.mcp || {};
    row(
      "/mcp",
      "MCP endpoint (2024): tools for models, at run time",
      mcp.verdict === "yes"
        ? "found"
        : mcp.verdict === "likely"
          ? "likely"
          : mcp.verdict === "maybe"
            ? "maybe"
            : mcp.verdict === "unknown"
              ? "no answer"
              : "absent",
      mcp.verdict === "yes" || mcp.verdict === "likely" ? "ok" : mcp.verdict === "maybe" || mcp.verdict === "unknown" ? "warn" : "off",
      mcp.detail,
    );
    var nl = ag.nlweb || {};
    // Four verdicts, four readings. This row printed "absent" for everything
    // that was not "maybe", which folded an auth-gated door AND a probe that
    // never got an answer into "there is nothing here" — the one claim this
    // module refuses to make anywhere else (classifyDoor keeps shut and
    // unreadable apart for exactly this reason, and the /mcp row above already
    // reads all four). "What it answers" is the tab that settles it, since a
    // knock cannot tell NLWeb-shaped from NLWeb.
    row(
      "/ask",
      "NLWeb (Microsoft, 2025): the site as a natural-language endpoint",
      nl.verdict === "likely" ? "likely" : nl.verdict === "maybe" ? "NLWeb-shaped" : nl.verdict === "unknown" ? "no answer" : "absent",
      nl.verdict === "likely" ? "ok" : nl.verdict === "maybe" || nl.verdict === "unknown" ? "warn" : "off",
      nl.detail,
    );
    var wm = ag.webmcp || {};
    row(
      "WebMCP",
      "in-page tools for browser agents (Chrome/W3C draft)",
      wm.found ? (wm.kind === "bridge" ? "CDN bridge" : "markers found") : "absent",
      wm.found ? "ok" : "off",
      wm.kind === "bridge" ? "an injected loader proxies this origin's MCP server into the page: " + wm.marker : wm.marker,
    );
    var card = ag.agentCard || {};
    row(
      ".well-known/agent-card.json",
      "A2A agent card: who this agent is, what it offers",
      card.present ? "found" : card.unknown ? "no answer" : "absent",
      card.present ? "ok" : card.unknown ? "warn" : "off",
      card.detail || card.note,
    );
    var mn = ag.mdNegotiation || {};
    row(
      "Accept: text/markdown",
      "content negotiation: the same URL, re-served for machines",
      mn.supported ? "supported" : mn.error ? "no answer" : "no",
      mn.supported ? "ok" : mn.error ? "warn" : "off",
      mn.supported ? "content-type flips to " + mn.contentType : mn.note || (mn.contentType ? "stays " + mn.contentType : ""),
    );
    var oa = ag.openapi || {};
    row(
      "/openapi.json",
      "OpenAPI: the build-time API contract",
      oa.present ? "found" : oa.unknown ? "no answer" : "absent",
      oa.present ? "ok" : oa.unknown ? "warn" : "off",
      oa.detail || oa.note,
    );
    var cat = ag.apiCatalog || {};
    row(
      ".well-known/api-catalog",
      "RFC 9264 linkset: a catalog of the site's APIs",
      cat.present ? "found" : cat.unknown ? "no answer" : "absent",
      cat.present ? "ok" : cat.unknown ? "warn" : "off",
      cat.detail || cat.note,
    );
    if (ag.aiPlugin && ag.aiPlugin.present) {
      row(".well-known/ai-plugin.json", "OpenAI plugin manifest (2023, retired): the fossil record", "found", "ok", ag.aiPlugin.detail);
    }
    var st = ag.strategy || {};
    var stBadge =
      st.verdict === "agent-native"
        ? { text: "agent-native", kind: "ok" }
        : st.verdict === "agent-readable"
          ? { text: "agent-readable", kind: "" }
          : { text: "human-only", kind: "warn" };
    return section(
      "Agent doors",
      stBadge,
      "Does this site publish surfaces for agents, or must they drive the human page? The semantic web's open question, asked live.",
      '<div class="lx-cap" style="margin:0 0 6px">' +
        esc(st.note || "") +
        '</div><table class="lx-bots"><tr><th>door</th><th>what it is</th><th>status</th><th>evidence</th></tr>' +
        rows +
        "</table>",
    );
  }

  function lensDiscovery() {
    var dsc = data.discovery;
    if (!dsc) return '<div class="lx-empty">No origin to probe.</div>';
    var out = '<div class="lx-cap" style="margin-bottom:10px">Probed at the site root: <b>' + esc(dsc.origin) + "</b></div>";
    out += doorsSection();

    function file(label, obj, caption, extra?: any) {
      var badge = obj && obj.ok ? { text: "found", kind: "ok" } : { text: obj && obj.status ? obj.status : "absent", kind: "off" };
      var inner;
      if (obj && obj.ok) {
        inner = (extra || "") + pre((obj.body || "").slice(0, 12000) + (obj.truncated ? "\n\n[... truncated]" : ""), true);
      } else {
        inner = '<div class="lx-none">' + (obj && obj.error ? esc(obj.error) : "not present") + "</div>";
      }
      return section(label, badge, caption, inner);
    }

    var sitemapExtra = "";
    if (dsc.sitemapXml && dsc.sitemapXml.ok) {
      var locs = (dsc.sitemapXml.body.match(/<loc>/gi) || []).length;
      var isIndex = /<sitemapindex/i.test(dsc.sitemapXml.body);
      sitemapExtra = '<div class="lx-cap">' + locs + (isIndex ? " child sitemaps" : " URLs") + " listed.</div>";
    }

    out += file("robots.txt", dsc.robotsTxt, "1994. The oldest crawler contract: who may fetch what.");
    out += file("sitemap.xml", dsc.sitemapXml, "2005, Google/Yahoo/Microsoft. The XML list of every URL worth crawling.", sitemapExtra);
    out += file("llms.txt", dsc.llmsTxt, "2024. A curated map of a site written for language models.");
    if (dsc.llmsFullTxt && dsc.llmsFullTxt.ok) out += file("llms-full.txt", dsc.llmsFullTxt, "2024. The expanded llms.txt: full text inlined for models.");

    // AGENTS.md — the CLI wave's instruction file. Present only when a real
    // Markdown body answered (an SPA catch-all doesn't count).
    var am = dsc.agentsMd || {};
    var amCaption = "2025. Plain-Markdown instructions for an agent working with this service, the CLI era's answer to “where's the contract.”";
    if (am.present) {
      out += section(
        "AGENTS.md",
        { text: "found" + (am.variant ? " (" + am.variant + ")" : ""), kind: "ok" },
        amCaption,
        pre((am.body || "").slice(0, 12000) + (am.truncated ? "\n\n[... truncated]" : ""), true),
      );
    } else {
      out += section(
        "AGENTS.md",
        { text: "absent", kind: "off" },
        amCaption,
        '<div class="lx-none">' + esc(am.note || "no /agents.md or /AGENTS.md found") + "</div>",
      );
    }
    if (dsc.aiTxt && dsc.aiTxt.ok) out += file("ai.txt", dsc.aiTxt, "AI-training opt-out manifest, a Spawning.ai convention.");
    if (dsc.securityTxt && dsc.securityTxt.ok) out += file(".well-known/security.txt", dsc.securityTxt, "RFC 9116. Where to report vulnerabilities.");

    var feeds = dsc.feeds || [];
    var feedsInner = feeds.length
      ? '<div class="lx-tags">' +
        feeds
          .map((f) => {
            var label = esc(f.type || "feed") + " &middot; " + esc(f.href);
            // f.href is the scanned page's own <link href>, and esc() keeps a
            // javascript: or data: URL intact, so only http(s) becomes a link
            // (the same guard as the TDM policy link above).
            return /^https?:\/\//i.test(f.href)
              ? '<a class="lx-tag" href="' + esc(f.href) + '" target="_blank" rel="noopener">' + label + "</a>"
              : '<span class="lx-tag">' + label + "</span>";
          })
          .join("") +
        "</div>"
      : '<div class="lx-none">none advertised in &lt;head&gt;</div>';
    out += section(
      "Feeds (RSS / Atom)",
      feeds.length ? { text: feeds.length, kind: "ok" } : { text: "none", kind: "off" },
      'The 2000s syndication web. Declared via <link rel="alternate">.',
      feedsInner,
    );

    return out;
  }

  // ---- status bar -------------------------------------------------------
  function renderStatus() {
    var parts: string[] = [];
    parts.push("<span><b>" + data.status + "</b> " + esc(httpText(data.status)) + "</span>");
    parts.push("<span>" + esc(view === "both" ? "Compare" : view.charAt(0).toUpperCase() + view.slice(1)) + "</span>");
    parts.push("<span>" + esc(data.contentType || "?") + "</span>");
    if (data.anatomy) parts.push("<span>" + bytes(data.anatomy.rawBytes) + "</span>");
    if (data.cost && data.cost.tiers && data.cost.tiers.length) parts.push("<span>~" + fmtTok(data.cost.tiers[0].tokens) + " tok</span>");
    parts.push("<span>" + data.elapsedMs + " ms</span>");
    if (data.redirected) parts.push("<span>&rarr; " + esc(data.finalUrl) + "</span>");
    if (browserData) parts.push("<span>Browser Run: " + (browserData.fromCache ? "cached" : "fresh") + "</span>");
    parts.push('<span style="margin-left:auto">fetched as ' + esc(data.fetchedBy) + "</span>");
    statusBar.innerHTML = parts.join("");
  }

  // Keep the lens tabs useful before the first fetch. A selected tab should
  // change the evidence pane immediately, even when there is no origin data
  // to inspect yet; the scan then replaces this primer with observed output.
  function renderIdleLens() {
    var primers = {
      readiness: {
        title: "Readiness",
        note: "Three opinions, kept separate until the arithmetic: standards, observed access, and recovered content.",
        rows: [
          "Cloudflare's independent Agent Readiness level",
          "Lens field evidence from an identified fetch and six named bot samples",
          "Lens's transparent content-recovery checks over Readability output",
        ],
      },
      anatomy: {
        title: "Anatomy",
        note: "The response surface a machine can read without interpreting the page.",
        rows: ["status, content type, and payload size", "headings, links, images, and readable text", "headers and accessibility clues"],
      },
      reader: {
        title: "Reader's guess",
        note: "What a reader-mode extractor thinks this page is, and how much of it that costs.",
        rows: [
          "Readability's extraction, from its own Worker",
          "the gap: words as served against words kept",
          "control labels that survived, which read as prose to an agent",
        ],
      },
      wire: {
        title: "What it costs",
        note: "Every request the page makes, and how much of the weight belongs to somebody else.",
        rows: ["the third-party share of transfer bytes", "every host that received a request", "the load in order, recorded over CDP"],
      },
      structured: {
        title: "Structured",
        note: "The entities and relationships a parser can lift from the markup.",
        // "RDFa, microdata" rather than "Microdata, RDFa": glossify matches
        // case-SENSITIVELY on purpose (it is what keeps Cloudflare's "Agent
        // Readiness" from being wrapped as the generic "agent"), so a lowercase
        // label sitting first in a row silently loses its definition while its
        // siblings keep theirs. Put the capitalized spellings first.
        rows: ["JSON-LD and Schema.org entities", "RDFa, microdata, and microformats", "Open Graph and Twitter preview fields"],
      },
      ai: {
        title: "AI view",
        note: "The compact representation and crawler signals available to a model.",
        rows: ["best-effort Markdown rendering", "robots and AI-specific directives", "token cost and a cleaner alternate surface"],
      },
      terms: {
        title: "Terms",
        note: "What a site asks of crawlers, what it enforces, and whether access is priced.",
        rows: ["per-bot robots.txt verdicts", "Content-Signal and TDM reservations", "the observed AadharshBot fetch and any wall"],
      },
      discovery: {
        title: "Discovery",
        note: "The doors an agent can find before it has to drive the human page.",
        rows: ["robots.txt, sitemap.xml, and llms.txt", "feeds and API/action descriptions", "MCP, NLWeb, WebMCP, and agent-card hints"],
      },
      tools: {
        title: "What it accepts",
        note: "The MCP tools this origin lists, read and never called.",
        rows: ["each tool's name and inputSchema", "a form built from that schema", "the JSON-RPC call an agent would send"],
      },
      nlweb: {
        title: "What it answers",
        note: "One real question to the origin's NLWeb /ask door, graded against NLWeb's result contract.",
        rows: ["the answer the door sends back", "whether its results are ones an agent can use", "a door that answers 200 with nothing usable"],
      },
      markdown: {
        title: "What agents get",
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
      esc(LENS_LABEL[lens] || p.title) +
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
    var n = Object.keys(counterfactuals).filter((key) => {
      return counterfactuals[key];
    }).length;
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
    syncRoving();
    if (humanH && !data) {
      humanH.innerHTML = view === "delta" ? "Human view &middot; baseline" : "Human view &middot; the live page";
    }
    if (machineH && !data) {
      machineH.innerHTML = view === "delta" ? "Delta view &middot; What changes" : "Machine view";
    }
  }

  // View and lens switches only replace content inside the existing page window,
  // so they apply it directly. A same-document View Transition was tried and
  // dropped: it had to be defused case by case (setVsChrome flipped its flag
  // outside the callback because syncUrl read it synchronously, and setLens
  // turned the animation off outright), so every caller was already steering
  // toward no transition.
  function setView(v, writeHistory?: any) {
    if (["both", "human", "machine", "browser", "delta"].indexOf(v) < 0) v = "both";
    view = v;
    try {
      localStorage.setItem("lx-mode", v);
    } catch (e) {
      // Storage throws in private mode and when full; the choice then lasts this visit only.
    }
    if (writeHistory !== false) syncUrl(true);
    panes.className = "lx-panes is-" + v;
    updateModeUi();
    if (data) {
      renderMachine();
      renderBrowser();
      renderStatus();
    } else {
      renderIdleLens();
      renderBrowser();
    }
  }
  function setLens(l, writeHistory?: any) {
    lens = l;
    if (writeHistory !== false) syncUrl(true);
    [].forEach.call(document.querySelectorAll(".lx-tab"), (b) => {
      var active = b.getAttribute("data-lens") === l;
      b.classList.toggle("is-on", active);
      b.setAttribute("aria-selected", active ? "true" : "false");
    });
    syncRoving();
    if (data) renderMachine();
    else {
      updateModeUi();
      renderIdleLens();
    }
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
  if (vsToggle)
    vsToggle.addEventListener("click", () => {
      if (!vsRow) return;
      var hidden = vsRow.classList.toggle("lx-off");
      vsToggle.setAttribute("aria-expanded", hidden ? "false" : "true");
      if (!hidden && vsInput) vsInput.focus();
    });
  if (vsCloseBtn)
    vsCloseBtn.addEventListener("click", () => {
      exitVs(true);
    });
  [].forEach.call(document.querySelectorAll(".lx-seg"), (b) => {
    b.addEventListener("click", () => {
      setView(b.getAttribute("data-view"));
    });
  });
  [].forEach.call(document.querySelectorAll(".lx-tab"), (b) => {
    b.addEventListener("click", () => {
      // Delta ignores the lens (it runs its own no-score narrative), so picking a
      // lens while in Delta looked like a dead click. Treat it as "show me that
      // evidence": drop back to Compare with the chosen lens selected.
      if (view === "delta") setView("both");
      setLens(b.getAttribute("data-lens"));
    });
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
      var i = items.indexOf(document.activeElement as HTMLElement);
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
        var t = e.target as HTMLElement | null;
        if (t && t.matches && t.matches(".lx-ogcard img")) t.style.display = "none";
      },
      true,
    );
  }

  // Fallback modal openers where Invoker Commands (commandfor="...") are not yet
  // supported; closing is handled natively by <form method="dialog"> everywhere.
  var abtDialog = document.getElementById("lx-abt-dialog") as HTMLDialogElement;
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
        if (view !== "both" && view !== "machine") setView("both");
        setLens(toLens);
      } else if (toView) {
        setView(toView);
      }
    });
  });

  var urlState = readUrlState();
  try {
    var savedView = localStorage.getItem("lx-mode");
    if (["both", "human", "machine", "browser", "delta"].indexOf(savedView) >= 0) view = savedView;
  } catch (e) {
    // Storage throws in private mode and when blocked; the view keeps its default.
  }
  if (urlState.view !== "both") view = urlState.view;
  if (urlState.lens !== "anatomy") lens = urlState.lens;
  counterfactuals = urlState.counterfactuals;
  setView(view, false);
  setLens(lens, false);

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
    if (state.url && state.url !== urlInput.value.trim()) {
      run(state.url);
      return;
    }
    if (!state.url && data) {
      data = null;
      clearScanResults();
      // the same idle text the server renders (renderLensShell), so Back to a
      // bare /lens reads exactly like arriving at one
      humanBody.innerHTML =
        '<div class="lx-empty">Paste any URL above.<span>You get the page a person sees, the raw file a machine gets instead, and what that difference costs.</span></div>';
      machineBody.innerHTML =
        '<div class="lx-empty">What the machine actually receives.<span>The raw file, the rules it is handed, and the bill for reading them.</span></div>';
      if (machineTop) machineTop.innerHTML = "";
      renderBrowser();
      statusBar.innerHTML = "<span>Idle. Nothing is fetched until you ask, and then just once, server-side, with no logging.</span>";
    }
    setView(view, false);
    setLens(lens, false);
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
        data = initialData;
        renderHuman();
        renderMachine();
        renderBrowser();
        renderStatus();
        maybeAutoRunBrowser();
      } else {
        showError(initialData);
      }
    } else if (qp) {
      if ((document as any).prerendering) {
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

  // ---- WebMCP: the handlers that need THIS WINDOW -----------------------
  //
  // lens-webmcp.js publishes the six definitions before interaction, without
  // hydrating this 80+ KiB client. A tool call then loads this file and crosses
  // one explicit boundary into these handlers. The registrar owns discovery,
  // schemas and safety; this closure owns `data`, `view`, `lens`, `vsData` and
  // the counterfactual switches. /mcp remains the private, server-side path.

  var wmBridge = window.LensWebMcp;
  if (!wmBridge) return;
  var WM_VIEWS = wmBridge.views;
  var WM_OPT_IN_NAMES = wmBridge.optIn;
  var WM_SWITCHES = wmBridge.switches;
  var WM_OPT_IN = { reader: runReader, wire: runWire, tools: runTools, nlweb: runNlweb, markdown: runMarkdown };

  function wmOk(obj) {
    return { content: [{ type: "text", text: JSON.stringify(obj, null, 1) }], structuredContent: obj };
  }
  function wmErr(message) {
    return { content: [{ type: "text", text: message }], isError: true };
  }

  // Poll rather than refactor. run(), runVs() and the five opt-in loaders are
  // fire-and-forget by design (each repaints as it goes and owns its own
  // staleness guard), and threading a promise back out of all six to satisfy a
  // caller would put the tool layer inside code paths a visitor's click shares.
  // A busy flag they already maintain is the cheaper seam.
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
      deltaSwitchesOn: Object.keys(counterfactuals).filter((k) => {
        return counterfactuals[k];
      }),
      // Which opt-in panes actually hold a result. An agent that skips this asks
      // for a reading the person has not paid for yet.
      tabsWithData: {
        reader: !!readerData,
        wire: !!wireData,
        tools: !!toolsData,
        nlweb: !!nlwebData,
        markdown: !!markdownData,
        browser: !!browserData,
        cloudflare: !!cloudflareData,
      },
      busy: busy || vsBusy,
    };
  }

  var tabs = Object.keys(LENS_LABEL);
  wmBridge.installHandlers({
    lens_scan: (args) => {
      var url = String((args && args.url) || "").trim();
      if (!url) return wmErr("A url is required.");
      if (busy || vsBusy) return wmErr("The Lens window is already fetching. Call lens_read_screen to see what it is doing.");
      // Hold the previous payload so a failure is distinguishable from a
      // success. A failed scan leaves `data` untouched and paints the reason
      // into the status bar, so returning wmScreen() blind would hand back a
      // tidy object describing the LAST scan, or an empty one, and call it a
      // result. That is the one thing this page exists not to do.
      var before = data;
      run(url);
      if (!busy) return wmErr("Lens refused that URL. It has to be an absolute http(s) address.");
      return wmSettle(() => {
        return busy;
      }, 60000).then(() => {
        if (!data || data === before) {
          return wmErr("The scan did not complete. Lens reported: " + (statusBar.textContent || "no reason given").replace(/\s+/g, " ").trim());
        }
        return wmOk(wmScreen());
      });
    },
    lens_compare_onscreen: (args) => {
      var left = String((args && args.left) || "").trim();
      var right = String((args && args.right) || "").trim();
      if (!left || !right) return wmErr("Both left and right are required.");
      if (busy || vsBusy) return wmErr("The Lens window is already fetching.");
      runVs(left, right);
      if (!vsBusy) return wmErr("Lens refused that pair. Both have to be absolute http(s) addresses.");
      return wmSettle(() => {
        return vsBusy;
      }, 60000).then(() => {
        if (!vsData || !vsData.ok) {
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
      if (tab && tabs.indexOf(tab) < 0) return wmErr("Unknown tab " + tab + ". Try one of: " + tabs.join(", ") + ".");
      // Order matters: setView("both") is what Delta needs before a lens
      // selection means anything, which is the same rule the tab row uses.
      if (pane) setView(pane);
      if (tab) {
        if (view === "delta" && !pane) setView("both");
        setLens(tab);
      }
      return wmOk(wmScreen());
    },
    lens_run_tab: (args) => {
      var tab = String((args && args.tab) || "");
      var starter = Object.prototype.hasOwnProperty.call(WM_OPT_IN, tab) ? WM_OPT_IN[tab] : null;
      if (!starter || WM_OPT_IN_NAMES.indexOf(tab) < 0) return wmErr("Unknown tab " + tab + ". Try one of: " + WM_OPT_IN_NAMES.join(", ") + ".");
      if (!data) return wmErr("Nothing is on screen yet. Call lens_scan first.");
      if (tab === "nlweb" && args && args.query) {
        // runNlweb re-reads the visible box and lets it win, so setting the
        // closure variable alone would be silently overwritten by whatever
        // the person last typed. Write both, and let the box win if it holds
        // something a human put there.
        nlwebQuery = String(args.query).slice(0, 200);
        var box = machineBody.querySelector<HTMLInputElement>("#lx-nlweb-q");
        if (box) box.value = nlwebQuery;
      }
      setLens(tab);
      starter();
      var pending = {
        reader: () => {
          return readerBusy;
        },
        wire: () => {
          return wireBusy;
        },
        tools: () => {
          return toolsBusy;
        },
        nlweb: () => {
          return nlwebBusy;
        },
        markdown: () => {
          return markdownBusy;
        },
      }[tab];
      return wmSettle(pending, 90000).then(() => {
        var got = { reader: readerData, wire: wireData, tools: toolsData, nlweb: nlwebData, markdown: markdownData }[tab];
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
      updateDeltaCount();
      syncUrl(true);
      renderMachine();
      return wmOk(wmScreen());
    },
  });
})();
