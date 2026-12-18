// lens-fragments.ts — server-rendered HTML fragments and modal dialogs for /lens.
// Pure HTML-escaped strings; renderLensShell wraps the document.

import { esc } from "./lib/http.ts";
import { lensSitemapVerdict } from "./lens-readiness.ts";

export function lensScriptJson(value) {
  return JSON.stringify(value)
    .replace(/</g, "\\u003c")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

export function lensHttpText(status) {
  if (status >= 200 && status < 300) return "OK";
  if (status >= 300 && status < 400) return "redirect";
  if (status === 402) return "Payment Required"; // the x402 chip's whole point; a bare "client error" is the least useful label for the demo the page ships to showcase 402
  if (status === 404) return "Not Found";
  if (status >= 400 && status < 500) return "client error";
  if (status >= 500) return "server error";
  return "";
}

export function lensReaderFragment(data, note?) {
  if (!data || !data.ok) return '<div class="lx-empty">' + esc((data && data.error) || "No page to show.") + "</div>";
  const a = data.anatomy;
  let out = note ? '<div class="lx-fallback-note">' + esc(note) + "</div>" : "";
  if (!a) return out + '<div class="lx-empty">No readable text either.</div>';
  const title = (data.structured && data.structured.title) || "";
  if (title) out += '<div class="lx-h-title">' + esc(title) + "</div>";
  if (a.headings && a.headings.length) {
    out += '<div class="lx-h-outline"><b>Document outline</b><br>';
    for (const h of a.headings.slice(0, 60)) {
      out += '<div style="padding-left:' + (h.level - 1) * 12 + 'px"><span style="color:#9aa">h' + h.level + "</span> " + esc(h.text) + "</div>";
    }
    out += "</div>";
  }
  return out + '<div class="lx-h-text">' + esc(a.text || "(no extractable text)") + "</div>";
}

export function lensHumanFragment(data) {
  if (!data || !data.ok) return lensReaderFragment(data);
  if (data.framable) {
    return (
      '<iframe class="lx-frame" src="' +
      esc(data.finalUrl) +
      '" sandbox="allow-same-origin allow-scripts allow-forms allow-popups allow-popups-to-escape-sandbox allow-modals"' +
      ' referrerpolicy="no-referrer-when-downgrade" loading="lazy"></iframe>'
    );
  }
  return lensReaderFragment(
    data,
    (data.frameReason ? "Framing refused (" + data.frameReason + ")." : "Embedding is blocked.") +
      " JavaScript can request a machine's render to stand in; this is the readable fallback.",
  );
}

export function lensMachineFragment(data, state) {
  if (!data || !data.ok) return '<div class="lx-empty">' + esc((data && data.error) || "No evidence yet.") + "</div>";
  const a = data.anatomy || {};
  const s = data.structured || {};
  const d = data.discovery || {};
  const ag = data.agent || {};
  const rows = [
    ["url", data.finalUrl || data.url],
    ["title", s.title || "(untitled)"],
    ["response", data.status + " " + lensHttpText(data.status)],
    ["Lens field evidence", data.readiness && data.readiness.field && data.readiness.field.overall != null ? data.readiness.field.overall + "/100" : "unknown"],
    ["local standards mirror", data.readiness && data.readiness.overall != null ? data.readiness.overall + "/100" : "unknown"],
    ["content-type", data.contentType || "(none)"],
    ["payload", (a.rawBytes || 0) + " B" + (data.truncated ? " (capped)" : "")],
    ["headings", a.headings ? a.headings.length : 0],
    ["fetched as", data.fetchedBy || "identified bot"],
  ]
    .map((row) => "<tr><td>" + esc(row[0]) + "</td><td>" + esc(row[1]) + "</td></tr>")
    .join("");
  const doors = (ag.strategy && ag.strategy.verdict) || "unknown";
  const files = [
    d.robotsTxt && d.robotsTxt.ok ? "robots.txt" : "",
    // Same rule the readiness check uses: an HTML page answering 200 at the
    // sitemap URL is not a sitemap, so it does not get listed as one here.
    lensSitemapVerdict(d.sitemapXml).valid ? "sitemap.xml" : lensSitemapVerdict(d.sitemapDeclared).valid ? "sitemap (declared in robots.txt)" : "",
    d.llmsTxt && d.llmsTxt.ok ? "llms.txt" : "",
  ].filter(Boolean);
  return (
    '<div class="lx-brief-lede"><b>Server-rendered machine summary.</b> JavaScript can enhance this into the full selected lens; this fragment is the no-script evidence floor.</div>' +
    '<div class="lx-sec"><div class="lx-sec-h">Observed document <span class="lx-badge ok">observed</span></div>' +
    '<div class="lx-cap">The minimum contract a machine can recover from this response.</div><table class="lx-kv">' +
    rows +
    "</table></div>" +
    '<div class="lx-sec"><div class="lx-sec-h">Available surfaces <span class="lx-badge">' +
    esc(doors) +
    "</span></div>" +
    '<div class="lx-cap">Evidence found during the server-side inspection.</div><div class="lx-tags">' +
    (files.length ? files.map((file) => '<span class="lx-tag">' + esc(file) + "</span>").join("") : '<span class="lx-none">no discovery files found</span>') +
    "</div></div>" +
    '<div class="lx-sec"><div class="lx-sec-h">Selected state <span class="lx-badge">' +
    esc(state.lens) +
    "</span></div>" +
    '<div class="lx-cap">View: ' +
    esc(state.view) +
    ". The browser enhancement can open the complete lens without changing the URL.</div></div>"
  );
}

// The no-JS floor of the Browser pane; the island replaces it once a run lands.
export function lensBrowserFragment() {
  return (
    '<div class="lx-browser-intro"><b>Browser Run view.</b> Ask Cloudflare to open this URL in a real headless browser and return the rendered page, screenshot, Markdown, accessibility tree, and a clear WebMCP lab boundary.' +
    '<div class="lx-cap">This is opt-in: browser execution is slower and can run page JavaScript. Runtime WebMCP discovery is reported separately and requires the Chrome-beta lab.</div>' +
    // The floor states what it cannot do rather than omitting it. The chips are
    // buttons that fetch, so interaction genuinely needs JavaScript, and a
    // reader with it off should learn that from the page instead of from its
    // absence.
    '<div class="lx-cap">Reading a page <i>after</i> interaction (opening collapsed sections, removing a consent overlay) needs JavaScript in your own browser. The scripts Lens is willing to run are published at <a href="/lens/browser?recipes=1">/lens/browser?recipes=1</a>.</div>' +
    '<button class="lx-browser-run" type="button" id="lx-browser-run">Run Browser Run snapshot</button></div>'
  );
}

export function lensStatusFragment(data, state) {
  if (!data || !data.ok) return '<span class="err">Failed:</span> <span>' + esc((data && data.error) || "unknown error") + "</span>";
  return (
    "<span><b>" +
    data.status +
    "</b> " +
    lensHttpText(data.status) +
    "</span>" +
    "<span>" +
    esc(state.view === "both" ? "Compare" : state.view.charAt(0).toUpperCase() + state.view.slice(1)) +
    "</span>" +
    "<span>" +
    esc(data.contentType || "?") +
    "</span>" +
    (data.anatomy ? "<span>" + data.anatomy.rawBytes + " B</span>" : "") +
    "<span>" +
    esc(String(data.elapsedMs || 0)) +
    " ms</span>" +
    (data.redirected ? "<span>&rarr; " + esc(data.finalUrl) + "</span>" : "") +
    '<span style="margin-left:auto">fetched as ' +
    esc(data.fetchedBy || "identified bot") +
    "</span>"
  );
}

export const LENS_VS_SURFACES = [
  ["llms", "llms.txt"],
  ["markdown", "markdown negotiation"],
  ["mcp", "MCP"],
  ["agentCard", "an agent card"],
  ["apiCatalog", "an API catalog"],
];

export function lensVsHost(u) {
  try {
    return new URL(u).hostname.replace(/^www\./, "");
  } catch {
    return String(u || "");
  }
}

export function lensVsBytes(n) {
  if (n == null) return "?";
  if (n < 1024) return n + " B";
  if (n < 1048576) return (n / 1024).toFixed(1) + " KB";
  return (n / 1048576).toFixed(2) + " MB";
}

function lensVsColumn(s, levelBadge: (s: any) => string) {
  const host = lensVsHost(s.finalUrl || s.url);
  // A side whose discovery did not run carries null doors and null surfaces.
  // Printing them as "0" and "no machine surfaces published" would state two
  // facts about a site nobody asked.
  const measured = !(s.phases && s.phases.discovery === false);
  const pub = LENS_VS_SURFACES.filter(([key]) => s.surfaces && s.surfaces[key])
    .map(([, label]) => '<span class="lx-tag">' + esc(label) + "</span>")
    .join("");
  const surfaces =
    pub ||
    (measured
      ? '<span class="lx-none">no machine surfaces published</span>'
      : '<span class="lx-none">not measured in this comparison' +
        (s.phases && s.phases.discoveryDeferred ? ", deferred to stay under the subrequest cap; compare again to fill it in" : "") +
        "</span>");
  const cost = s.cost
    ? "~" +
      (s.cost.tokens >= 1000 ? (s.cost.tokens / 1000).toFixed(1) + "k" : s.cost.tokens) +
      " tokens &middot; $" +
      s.cost.usdPerRead.toFixed(s.cost.usdPerRead >= 0.1 ? 2 : 4) +
      "/read"
    : "no cost model (non-HTML)";
  const rows = [
    ["response", (s.status == null ? "?" : s.status) + " " + lensHttpText(s.status || 0)],
    ["terms", s.tier || "unknown"],
    ["agent doors", measured ? String(s.doors || 0) : "not measured"],
    ["one model read", null], // placeholder; cost carries markup, rendered below
    ["payload", lensVsBytes(s.bytes)],
    ["words", String(s.wordCount || 0)],
  ]
    .map((row) => "<tr><td>" + esc(row[0]) + "</td><td>" + (row[1] == null ? cost : esc(row[1])) + "</td></tr>")
    .join("");
  return (
    '<div class="lx-vs-col"><div class="lx-vs-h"><span>' +
    esc(host) +
    '</span><a href="/lens?url=' +
    esc(encodeURIComponent(s.url)) +
    '">full scan &rarr;</a></div>' +
    '<div class="lx-vs-body"><div class="lx-vs-score"><b>' +
    (s.readiness == null ? "?" : esc(s.readiness)) +
    "<span>/100</span></b>" +
    levelBadge(s) +
    " <span>" +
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

export function renderLensVsFragment(payload, levelBadge: (s: any) => string) {
  if (!payload || !payload.ok) {
    return '<div class="lx-empty">' + esc((payload && payload.error) || "The comparison did not run.") + "</div>";
  }
  const L = payload.left,
    R = payload.right;
  let headline = "";
  if (L && R && L.readiness != null && R.readiness != null) {
    const win = L.readiness >= R.readiness ? L : R;
    const lose = win === L ? R : L;
    const extras = LENS_VS_SURFACES.filter(([key]) => win.surfaces && win.surfaces[key] && !(lose.surfaces && lose.surfaces[key])).map(([, label]) => label);
    const spread =
      win.readiness === lose.readiness
        ? "<b>" + esc(win.readiness) + " apiece.</b> Same score, one rubric."
        : "<b>" +
          esc(lensVsHost(win.finalUrl || win.url)) +
          " " +
          esc(win.readiness) +
          ", " +
          esc(lensVsHost(lose.finalUrl || lose.url)) +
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
  return (
    '<div class="lx-vs-note">Two sites, one rubric, same evidence rules. Every number here links back to a full scan.</div>' +
    '<div class="lx-vs-grid">' +
    lensVsColumn(L || {}, levelBadge) +
    lensVsColumn(R || {}, levelBadge) +
    "</div>" +
    headline
  );
}

export const LENS_SOW_MONTH = "2026-08";
export const LENS_SOW_CHECKED = "checked " + LENS_SOW_MONTH;
export const LENS_SOW_FACTS = [
  {
    stat: "56.0%",
    rail: "of HTML requests are bots",
    claim:
      "Automated clients sent 56.0% of HTML page requests in Cloudflare's latest published window: 47.2% from non-AI bots, 5.8% from AI bots, and 3.0% from mixed-purpose bots.",
    src: "Cloudflare Radar",
    href: "https://radar.cloudflare.com/ai-insights?dateStart=2026-04-10&dateEnd=2026-07-28",
  },
  {
    stat: "10.0% / 9.7%",
    railStat: "10.0%",
    rail: "of desktop pages have llms.txt",
    claim:
      "HTTP Archive found an llms.txt file on 10.0% of desktop pages and 9.7% of mobile pages in June 2026. Both shares were about 4.7 times their July 2025 level.",
    src: "HTTP Archive",
    href: "https://httparchive.org/reports/search-engine-optimization",
  },
  {
    stat: ">10k servers",
    railStat: ">10k",
    rail: "public MCP servers",
    claim: "More than 10,000 MCP servers had been published when MCP joined the Linux Foundation's Agentic AI Foundation in December 2025.",
    src: "Linux Foundation",
    href: "https://www.linuxfoundation.org/press/linux-foundation-announces-the-formation-of-the-agentic-ai-foundation",
  },
  {
    stat: "100+ agent skills",
    claim:
      "Google Workspace's CLI ships more than 100 agent skills, returns structured JSON, and builds its command surface from Google's Discovery Service at runtime.",
    src: "Google Workspace CLI",
    href: "https://github.com/googleworkspace/cli",
  },
  {
    stat: "2 pay-per-use partners",
    claim:
      "Cloudflare is testing pay per use with Ceramic.ai and You.com, tying payment to content appearing in results instead of the number of times a crawler fetches it.",
    src: "Cloudflare",
    href: "https://blog.cloudflare.com/making-ai-search-smarter/",
  },
  {
    stat: "$898.13K / 9.04M txns",
    railStat: "$898K",
    rail: "in x402 volume over 30 days",
    claim: "x402scan recorded $898.13K of volume across 9.04 million transactions over the past 30 days. That is about $0.10 per transaction on average.",
    src: "x402scan",
    href: "https://www.x402scan.com/",
  },
];

// The compact form: a status strip of the four headline numbers, always on the
// page, with one Luna "?" button opening the sourced panel. This is what the
// dialog used to do by popping itself open on arrival, minus the interruption.
export function lensStateOfWebRail(glossify: (s: string, only?: readonly string[]) => string) {
  // Past the first two, facts drop out under 560px rather than turning the strip
  // into a five-line block above the address bar. The "?" holds all six anyway.
  // The rail is the first screen, and it opens on llms.txt / MCP / x402 — three
  // terms that lose a non-technical reader in the first four seconds. glossify
  // makes each one hoverable in place rather than rewriting the fact around it.
  const items = LENS_SOW_FACTS.filter((f) => f.rail)
    .map((f, i) => '<span class="lx-sow-i' + (i > 1 ? " lx-sow-i-x" : "") + '"><b>' + esc(f.railStat || f.stat) + "</b> " + glossify(esc(f.rail)) + "</span>")
    .join("");
  return (
    '<div class="lx-sow-rail">' +
    '<span class="lx-sow-facts">' +
    '<span class="lx-sow-rail-k">The machine web, ' +
    LENS_SOW_MONTH +
    ":</span>" +
    items +
    "</span>" +
    '<button class="xp-button lx-sow-q" type="button" commandfor="lx-sow-dialog" command="show-modal" data-sow-open title="The state of the machine web" aria-label="The state of the machine web: six sourced facts">?</button>' +
    "</div>"
  );
}

export function lensStateOfWebPanel(glossify: (s: string, only?: readonly string[]) => string) {
  const cards = LENS_SOW_FACTS.map(
    (f) =>
      '<div class="lx-sow-card"><div class="lx-sow-stat">' +
      esc(f.stat) +
      "</div>" +
      '<div class="lx-sow-claim">' +
      esc(f.claim) +
      "</div>" +
      '<div class="lx-sow-src"><a href="' +
      esc(f.href) +
      '" target="_blank" rel="noopener">' +
      esc(f.src) +
      "</a> &middot; " +
      LENS_SOW_CHECKED +
      "</div></div>",
  ).join("");
  // closedby="any" is the native light-dismiss (click-outside plus Esc) where it
  // exists; lens.js keeps a backdrop-click listener for browsers that lack it.
  return (
    '<dialog class="lx-sow-dialog" id="lx-sow-dialog" closedby="any" aria-labelledby="lx-sow-title">' +
    '<form method="dialog" class="lx-sow-tb"><span class="lx-sow-kicker" id="lx-sow-title">The state of the machine web</span>' +
    '<button class="lx-sow-x" type="submit" id="lx-sow-close" title="Close" aria-label="Close"></button></form>' +
    '<div class="lx-sow-inner">' +
    '<div class="lx-sow-grid">' +
    cards +
    "</div>" +
    '<div class="lx-sow-foot">A page\'s second life as data is now the busier one. The lenses here measure whether a machine can actually <b>read</b>, <b>understand</b>, and <b>act</b> on a page once it has fetched it. Paste a URL to see one site\'s answer, or watch the movement over time in <a href="/lens/census">the weekly census</a> of 16 representative sites.</div>' +
    "</div></dialog>"
  );
}

// The About dialog: the page's argument, stated once, in order. Everything on
// /lens is evidence for a three-act story about machine access to the web (the
// semantic web asked publishers first; models now brute-force the human page
// and pay the difference; the open question is acting, not reading), but the
// acts were scattered across lens captions where only a completionist would
// assemble them. This panel is the assembly, with a jump into the lens that
// proves each act live. Same dialog chrome as the machine-web panel; opened
// from the footer's own self-description.
export const LENS_ERAS: Array<{ era: string; years: string; label: string; claim: string; jumps: Array<{ lens?: string; view?: string; label?: string }> }> = [
  {
    era: "Past",
    years: "1995-2011",
    label: "The semantic web asked first.",
    claim:
      "Publishers marked meaning up front: meta tags (1995), microformats (2005), RDFa (2008), microdata (2009), Open Graph (2010), and JSON-LD (2011). These layers let machines read facts instead of guessing from prose. The ones that delivered visible traffic, especially link previews, survived; the rest mostly fossilized in place.",
    jumps: [{ lens: "structured" }, { lens: "anatomy" }],
  },
  {
    era: "Present",
    years: "2022-now",
    label: "Models pay the difference.",
    claim:
      "Models changed the bargain. They scrape pages built for people and pay the difference in tokens, so publishers no longer have to mark everything up first. Sites answer that appetite with crawler rules, AI-use signals, bot challenges, and pay-per-crawl.",
    jumps: [{ lens: "ai" }, { lens: "terms" }],
  },
  {
    era: "Future",
    years: "2024-on",
    label: "From reading to acting.",
    claim:
      "The next question is action. Can a site publish tools, identity, payment, and instructions that let an agent do something without driving a human interface? Lens probes those surfaces and lets you switch the missing ones on as counterfactuals.",
    jumps: [{ lens: "discovery" }, { lens: "readiness" }, { view: "delta", label: "Delta" }],
  },
];

export function lensAboutPanel(tabLabels: Record<string, string>, glossify: (s: string, only?: readonly string[]) => string) {
  const eras = LENS_ERAS.map((e) => {
    const jumps = e.jumps
      .map((j) =>
        j.view
          ? '<button class="lx-chip lx-goto" type="button" data-goto-view="' + esc(j.view) + '">' + esc(j.label || j.view) + "</button>"
          : '<button class="lx-chip lx-goto" type="button" data-goto-lens="' +
            esc(j.lens) +
            '">' +
            esc((j.lens && tabLabels[j.lens]) || j.lens || "") +
            "</button>",
      )
      .join(" ");
    return (
      '<div class="lx-abt-era"><div class="lx-abt-when"><b>' +
      esc(e.era) +
      "</b><span>" +
      esc(e.years) +
      "</span></div>" +
      '<div><div class="lx-abt-label">' +
      esc(e.label) +
      "</div>" +
      '<div class="lx-abt-claim">' +
      glossify(esc(e.claim)) +
      "</div>" +
      '<div class="lx-abt-jumps"><span>See it live:</span> ' +
      jumps +
      "</div></div></div>"
    );
  }).join("");
  return (
    '<dialog class="lx-sow-dialog" id="lx-abt-dialog" closedby="any" aria-labelledby="lx-abt-title">' +
    '<form method="dialog" class="lx-sow-tb"><span class="lx-sow-kicker" id="lx-abt-title">About The Other Web</span>' +
    '<button class="lx-sow-x" type="submit" id="lx-abt-close" title="Close" aria-label="Close"></button></form>' +
    '<div class="lx-sow-inner">' +
    '<div class="lx-abt-thesis">Every page now has two audiences: people, and the machines reading over their shoulders. This instrument watches the second one. Its story runs in three acts, and each act opens the evidence beneath it.</div>' +
    eras +
    '<div class="lx-abt-rules"><b>How this instrument behaves</b><ul class="lx-why">' +
    "<li>Every fetch is identified and cryptographically signed as AadharshBot, apart from the bot-view samples, which are the one disclosed exception.</li>" +
    "<li>A bot-view sample sends one crawler's published user-agent, read-only and unsigned, to record what that identity gets served. Chrome and curl ride along as controls, because a 403 on every crawler says nothing until something proves the door opens at all.</li>" +
    "<li>Every verdict stays pinned to evidence you can open. A probe that never answered reads as unknown.</li>" +
    "<li>Absent metadata renders as absent. Nothing is guessed or backfilled.</li>" +
    "<li>Delta's simulations stay amber. Green is reserved for signals actually observed.</li>" +
    "<li>One fetch per ask, server-side, with no logging.</li>" +
    "</ul></div>" +
    '<div class="lx-cf-credit">Rubric after IsItAgentReady. Pedagogy after Seymour Papert\'s micro-worlds and <a href="https://www.geoffreylitt.com/2026/07/02/understanding-is-the-new-bottleneck" target="_blank" rel="noopener">Geoffrey Litt</a>. Window chrome after Redmond, 2001.</div>' +
    "</div></dialog>"
  );
}
