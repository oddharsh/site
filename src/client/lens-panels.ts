// lens-panels.js — secondary /lens inspection tabs and Machine-view briefing,
// loaded lazily by lens.js when the visitor leaves the default Anatomy view.
//
// Keeps Structured, AI view, Terms, Discovery, the page-registered WebMCP table,
// and the full Machine briefing / Agent trace / Lens focus off the eager initial
// payload while reusing the shell's single glossary and formatting kit.

import type { LensUiKit } from "./lens-kit.js";

export interface LensPanelsContext {
  data: any;
  lens: string;
  readerData: any;
  wireData: any;
  kit: LensUiKit;
}

export function lensFocus(ctx: LensPanelsContext): string {
  const { data, lens, readerData, wireData, kit } = ctx;
  const { bytes, fmtTok, has, httpText, section, kvTable, tags } = kit;
  const a = data.anatomy || {};
  const s = data.structured || {};
  const ag = data.agent || {};
  const st = ag.strategy || {};
  const d = data.discovery || {};
  const t = data.terms || {};
  const jsonld = s.jsonld ? s.jsonld.length : 0;
  const micro = s.microdata && s.microdata.itemtypes ? s.microdata.itemtypes.length : 0;
  const rdfa = s.rdfa && s.rdfa.typeof ? s.rdfa.typeof.length : 0;
  const mf = s.microformats ? s.microformats.length : 0;

  const entityTypes: string[] = [];
  (s.jsonld || []).forEach((b: any) => {
    (b.types || []).forEach((x: string) => {
      if (entityTypes.indexOf(x) < 0) entityTypes.push(x);
    });
  });
  let title: string;
  let badgeData: { text: string; kind?: string };
  let caption: string;
  let rows: Record<string, any>;
  let extra = "";

  if (lens === "readiness") {
    const rr = data.readiness || {};
    const rf = rr.field || {};
    const firstFix = rr.nextActions && rr.nextActions[0];
    title = "Field evidence focus";
    badgeData = { text: rf.overall == null ? "unknown" : rf.overall + "/100", kind: rf.overall >= 75 ? "ok" : "warn" };
    caption = "This is what Lens observed itself; external standards and Readability recovery join it only in Agent-ready?.";
    rows = {
      "identified fetch": data.status == null ? "unknown" : data.status,
      "bot samples": rr.botViews ? rr.botViews.length : 0,
      "machine door": data.agent && data.agent.strategy ? data.agent.strategy.verdict : "unknown",
      "next standards gap": firstFix ? firstFix.label || firstFix.key || "check" : "none observed",
    };
  } else if (lens === "anatomy") {
    const alt = a.imgTotal ? a.imgTotal - a.imgNoAlt + " / " + a.imgTotal + " images have alt" : "no images found";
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
    const rd = readerData;
    const dropped = rd && rd.ok && rd.dropped ? rd.dropped.pct : null;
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
    const wd = wireData;
    const third = wd && wd.ok ? wd.thirdParty.bytesPct : null;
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
    const md = ag.mdNegotiation && ag.mdNegotiation.supported ? "negotiated text/markdown" : "HTML only";
    const markdownTier = ((data.cost && data.cost.tiers) || []).filter((x: any) => x.key === "markdown")[0];
    const directives = (data.ai && data.ai.directives) || {};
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
    const tier = (t.spectrum && t.spectrum.tier) || "unknown";
    const blocked = (t.scoreboard || []).filter((b: any) => b.verdict === "block").length;
    const enforcement = t.enforcement && (t.enforcement.challenged ? "bot challenge" : t.enforcement.blocked ? "fetch refused" : "fetch passed");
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
    const doors = [ag.mcp, ag.nlweb, ag.webmcp, ag.agentCard, ag.openapi, ag.apiCatalog].filter(
      (x: any) => x && (x.verdict === "yes" || x.verdict === "likely" || x.verdict === "maybe" || x.present || x.found),
    ).length;
    const maps = (d.llmsTxt && d.llmsTxt.ok ? 1 : 0) + (d.sitemapXml && d.sitemapXml.ok ? 1 : 0);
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

export function agentTrace(ctx: LensPanelsContext): string {
  const { data, kit } = ctx;
  const { esc, bytes, fmtTok, fmtUsd, httpText, section, glossify } = kit;
  const a = data.anatomy || {};
  const s = data.structured || {};
  const d = data.discovery || {};
  const ag = data.agent || {};
  const st = ag.strategy || {};
  const c = data.cost && data.cost.tiers && data.cost.tiers[0];
  const rate = (data.cost && data.cost.rates && data.cost.rates[0]) || { usdPerMtok: 3 };

  const lines: Array<{ kind: string; text: string }> = [];
  const line = (kind: string, text: string) => {
    lines.push({ kind, text });
  };

  // READ
  const costNote = c ? " (~" + fmtTok(c.tokens) + " tok, " + fmtUsd((c.tokens / 1e6) * rate.usdPerMtok) + " at " + (rate.model || "Sonnet") + " rates)" : "";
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
  const md = ag.mdNegotiation;
  if (md && md.supported) line("ok", "Asked for text/markdown → the site served a clean machine copy. No HTML tax.");
  else line("warn", "Asked for text/markdown → still HTML. Paying the token tax to read markup meant for a browser.");
  // UNDERSTAND
  const jsonld = (s.jsonld || []).length;
  if (jsonld) {
    const types: string[] = [];
    (s.jsonld || []).forEach((b: any) => {
      (b.types || []).forEach((x: string) => {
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
  const action = st.action && st.action.length;
  if (action) line("ok", "Probed for an action surface → " + st.action.join(", ") + ". It can call, not just read.");
  else {
    const doorNote = d.agentsMd && d.agentsMd.present ? " (an AGENTS.md exists, but that's instructions, not a callable endpoint)" : "";
    line(
      "warn",
      "Probed for a callable contract (MCP, OpenAPI, agent-card)" +
        doorNote +
        " → none. To do anything it must drive the human page and guess at side effects.",
    );
  }
  // AUTHORIZE
  const authority =
    (d.oauthProtectedResource && d.oauthProtectedResource.ok) ||
    (d.oauthDiscovery &&
      ((d.oauthDiscovery.openidConfiguration && d.oauthDiscovery.openidConfiguration.ok) ||
        (d.oauthDiscovery.oauthAuthorizationServer && d.oauthDiscovery.oauthAuthorizationServer.ok)));
  const keyless = !authority && data.readiness && data.readiness.keyless;
  if (authority) line("ok", "Checked for a delegated-authority boundary → OAuth discovery present. A user could grant scoped access.");
  else if (keyless) line("ok", "Checked for a consent boundary → not applicable: " + keyless + ", so there is no credential to delegate.");
  else line("warn", "Checked for a consent boundary → none. No scoped, revocable way to act on a user's behalf.");

  let verdict: string;
  let vkind: string;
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

  const body = lines
    .map((l) => {
      const glyph = l.kind === "ok" ? "✓" : l.kind === "no" ? "✗" : "•";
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

export function machineBrief(ctx: LensPanelsContext): string {
  const { data, kit } = ctx;
  const { esc, bytes, httpText, section, kvTable, briefTable, pre } = kit;
  const a = data.anatomy || {};
  const s = data.structured || {};
  const d = data.discovery || {};
  const ag = data.agent || {};
  const st = ag.strategy || {};
  const t = data.terms || {};
  const jsonldCount = s.jsonld ? s.jsonld.length : 0;
  const microCount = s.microdata && s.microdata.itemtypes ? s.microdata.itemtypes.length : 0;
  const rdfaCount = s.rdfa && s.rdfa.typeof ? s.rdfa.typeof.length : 0;
  const relCount = s.relLinks ? s.relLinks.length : 0;
  const title = s.title || "(untitled)";
  const robots = d.robotsTxt && d.robotsTxt.ok ? "robots.txt answered" : d.robotsTxt && d.robotsTxt.error ? "robots.txt unknown" : "no robots.txt";
  const spectrum = t.spectrum && t.spectrum.tier ? t.spectrum.tier : "unknown";
  const facts = {
    "url": data.finalUrl,
    "title": title,
    "response": data.status + " " + httpText(data.status),
    "content-type": data.contentType || "(none)",
    "payload": bytes(a.rawBytes) + (data.truncated ? " (capped)" : ""),
    "headings": a.headings ? a.headings.length : 0,
    "links in head": relCount,
    "fetched as": data.fetchedBy || "identified bot",
  };
  let out =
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
      ["policy", robots + "; spectrum: " + spectrum, robots === "robots.txt answered" ? "observed" : "unknown", robots === "robots.txt answered" ? "" : "warn"],
      [
        "markdown",
        ag.mdNegotiation && ag.mdNegotiation.supported ? "same URL serves text/markdown" : "HTML response stays HTML",
        ag.mdNegotiation && ag.mdNegotiation.supported ? "supported" : "absent",
        ag.mdNegotiation && ag.mdNegotiation.supported ? "ok" : "off",
      ],
    ]),
  );
  const briefText =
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

// The Tools tab's OTHER catalogue, and the reason it sits there rather than
// under "What it costs" where its data is fetched: both answer "what does this
// site let an agent do". They just come from different places. /mcp is a SERVER
// catalogue anything can POST to; these are tools the page registers into
// document.modelContext with its own JavaScript, so nothing you can fetch will
// ever reveal them and an origin whose whole agent surface is browser-local
// reads as having none. Seeing them means running the page, which is what the
// Wire tab's CDP session already does.
export function webmcpSection(ctx: LensPanelsContext): string {
  const { wireData, kit } = ctx;
  const { esc, section } = kit;
  const w = wireData && wireData.webmcp;
  const head = "Tools the PAGE registers";
  if (!wireData) {
    return section(
      head,
      { text: "not read" },
      "Browser-local tools only exist once the page has run.",
      '<div class="lx-wmcp-intro">A site can hand an agent tools that live in the document rather than on the server. ' +
        "Reading them means rendering the page, so this fills in when you run <b>What it costs</b>.</div>",
    );
  }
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
  const split =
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
  const rows = (w.tools || [])
    .map((t: any) => {
      const kind =
        t.readOnly === true
          ? '<span class="lx-wmcp-read">read</span>'
          : t.readOnly === false
            ? '<span class="lx-wmcp-write">write</span>'
            : '<span class="lx-wmcp-k">unstated</span>';
      const args = (t.params || []).map((a: any) => "<code>" + esc(a.name) + (a.required ? "*" : "") + "</code>").join(" ");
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

export function lensStructured(ctx: LensPanelsContext): string {
  const { data, kit } = ctx;
  const { esc, has, section, kvTable, tags, pre } = kit;
  const s = data.structured;
  if (!s) return '<div class="lx-empty">No HTML to parse for structured data.</div>';
  let out = "";
  if (s.parseError)
    out += section(
      "Read partway",
      { text: "incomplete", kind: "warn" },
      "The parser gave up partway down this page, so anything past that point is missing here.",
      pre(s.parseError),
    );

  const metaOrder = ["description", "keywords", "robots", "author", "generator", "viewport", "theme-color", "application-name"];
  out += section(
    "Meta tags",
    null,
    "The original machine-readable layer (1995). description + keywords were the first SEO surface.",
    kvTable(s.meta || {}, metaOrder.concat(Object.keys(s.meta || {}).filter((k) => metaOrder.indexOf(k) < 0))),
  );

  if (has(s.og)) {
    let card = '<div class="lx-ogcard">';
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
    const blocks = s.jsonld
      .map((b: any) => {
        if (b.valid) {
          const types =
            b.types && b.types.length
              ? '<div class="lx-tags">' + b.types.map((t: string) => '<span class="lx-tag">' + esc(t) + "</span>").join("") + "</div>"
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

function econSection(ctx: LensPanelsContext): string {
  const { data, kit } = ctx;
  const { esc, bytes, fmtTok, fmtUsd, section } = kit;
  const c = data.cost;
  if (!c || !c.tiers || !c.tiers.length) return "";
  const rate = (c.rates && c.rates[0]) || { model: "reference", usdPerMtok: 3 };
  const base = c.tiers[0];
  let rows =
    '<tr><th>representation</th><th class="num">size</th><th class="num">~tokens</th><th class="num">1 read</th><th class="num">1,000 reads</th><th></th></tr>';
  c.tiers.forEach((t: any) => {
    const usd = (t.tokens / 1e6) * rate.usdPerMtok;
    const mult = t !== base && t.tokens > 0 ? Math.round(base.tokens / t.tokens) : 0;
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
  let summary = "";
  if (c.tiers.length > 1) {
    const cheapest = c.tiers[c.tiers.length - 1];
    const multAll = cheapest.tokens ? Math.round(base.tokens / cheapest.tokens) : 0;
    const per1k = fmtUsd((base.tokens / 1e6) * rate.usdPerMtok * 1000);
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
  const others = (c.rates || [])
    .slice(1)
    .map((r: any) => r.model + " $" + r.usdPerMtok)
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

export function lensAI(ctx: LensPanelsContext): string {
  const { data, kit } = ctx;
  const { bytes, section, kvTable, pre } = kit;
  let out = econSection(ctx);
  const d = (data.ai && data.ai.directives) || {};
  const dir = {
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
  const md = data.ai && data.ai.markdown ? data.ai.markdown : "(no markdown: non-HTML or empty body)";
  out += section(
    "Markdown rendering",
    { text: bytes(md.length) },
    "Best-effort HTML to Markdown, roughly what a basic LLM scraper ingests. The clean signal under the markup.",
    pre(md, true),
  );
  return out;
}

export function lensTerms(ctx: LensPanelsContext): string {
  const { data, kit } = ctx;
  const { esc, has, section, kvTable, pre } = kit;
  const t = data.terms;
  if (!t) return '<div class="lx-empty">No terms to read (the origin never answered the probes).</div>';
  let out = "";

  const TIERS = [
    { k: "open", label: "Open", sub: "no terms set" },
    { k: "signaled", label: "Signaled", sub: "asks, via robots" },
    { k: "enforced", label: "Enforced", sub: "blocks at the edge" },
    { k: "paid", label: "Paid", sub: "charges for access" },
  ];
  const strip =
    '<div class="lx-spectrum">' +
    TIERS.map((x) => '<div class="lx-spec' + (t.spectrum.tier === x.k ? " is-here" : "") + '"><b>' + x.label + "</b><span>" + x.sub + "</span></div>").join(
      "",
    ) +
    "</div>";
  const why = '<ul class="lx-why">' + (t.spectrum.reasons || []).map((r: string) => "<li>" + esc(r) + "</li>").join("") + "</ul>";
  out += section(
    "Where this site sits",
    { text: t.spectrum.tier, kind: t.spectrum.tier === "open" ? "ok" : t.spectrum.tier === "signaled" ? "" : "warn" },
    "Open to any bot, gated behind payment, or anywhere in between. The agentic web's actual terms of service.",
    strip + why,
  );

  const KIND: Record<string, string> = { search: "Search engines", train: "AI training crawlers", answers: "AI answer engines (live retrieval)" };
  const blocked = (t.scoreboard || []).filter((b: any) => b.verdict === "block").length;
  let rows = "<tr><th>crawler</th><th>runs it</th><th>verdict</th><th>why</th></tr>";
  let lastKind: string | null = null;
  (t.scoreboard || []).forEach((b: any) => {
    if (b.kind !== lastKind) {
      rows += '<tr class="lx-kindrow"><td colspan="4">' + KIND[b.kind] + "</td></tr>";
      lastKind = b.kind;
    }
    let badgeHtml: string;
    let why2: string;
    if (t.robotsUnknown) {
      badgeHtml = '<span class="lx-badge warn">unknown</span>';
      why2 = "robots.txt unreachable: " + (t.robotsError || "no answer");
    } else if (!t.robotsPresent) {
      badgeHtml = '<span class="lx-badge off">no robots.txt</span>';
      why2 = "nothing to obey";
    } else if (b.verdict === "block") {
      badgeHtml = '<span class="lx-badge no">blocked</span>';
      why2 = (b.rule || "") + " (as " + b.matchedUa + ")";
    } else if (b.matchedUa && b.matchedUa !== "*") {
      badgeHtml = '<span class="lx-badge ok">allowed</span>';
      why2 = (b.rule || "no matching rule") + " (named as " + b.matchedUa + ")";
    } else if (b.matchedUa === "*") {
      badgeHtml = '<span class="lx-badge ok">allowed</span>';
      why2 = (b.rule || "no matching rule") + " (under *)";
    } else {
      badgeHtml = '<span class="lx-badge off">unmentioned</span>';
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
      badgeHtml +
      '</td><td class="rule">' +
      esc(why2) +
      "</td></tr>";
  });
  const sbBadge = t.robotsUnknown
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

  let sig: string;
  if (t.signals && t.signals.length) {
    sig = t.signals
      .map((s: any) => {
        const chips = ["search", "ai-input", "ai-train"]
          .map((k) => {
            const v = s.parsed[k];
            const kind = v === "yes" ? "ok" : v === "no" ? "no" : "off";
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

  const paid = t.paid || {};
  let paidInner = "";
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

  const enf = t.enforcement || {};
  let enfInner: string;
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

  const tdm = t.tdmrep || {};
  let tdmBadge: { text: string; kind?: string };
  let tdmInner: string;
  if (!tdm.present) {
    tdmBadge = { text: "absent", kind: "off" };
    tdmInner = '<div class="lx-none">not present' + (tdm.invalid ? " (something answered at the path, but " + esc(tdm.invalid) + ")" : "") + "</div>";
  } else {
    const where = tdm.location ? ", by the rule at " + esc(tdm.location) : "";
    if (tdm.reserved === false) {
      tdmBadge = { text: "not reserved", kind: "ok" };
      tdmInner = '<div class="lx-fallback-note">TDM rights not reserved (mining permitted)' + where + ".</div>";
    } else if (tdm.reserved === true) {
      const pol =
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

function doorsSection(ctx: LensPanelsContext): string {
  const { data, kit } = ctx;
  const { esc, section } = kit;
  const ag = data.agent;
  if (!ag) return "";
  let rows = "";
  const row = (name: string, note: string, badgeText: string, kind: string, detail?: string) => {
    rows +=
      '<tr><td class="ua">' +
      esc(name) +
      "</td><td>" +
      esc(note) +
      '</td><td><span class="lx-badge ' +
      kind +
      '">' +
      esc(badgeText) +
      '</span></td><td class="rule">' +
      esc(detail || "") +
      "</td></tr>";
  };
  const mcp = ag.mcp || {};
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
  const nl = ag.nlweb || {};
  row(
    "/ask",
    "NLWeb (Microsoft, 2025): the site as a natural-language endpoint",
    nl.verdict === "likely" ? "likely" : nl.verdict === "maybe" ? "NLWeb-shaped" : nl.verdict === "unknown" ? "no answer" : "absent",
    nl.verdict === "likely" ? "ok" : nl.verdict === "maybe" || nl.verdict === "unknown" ? "warn" : "off",
    nl.detail,
  );
  const wm = ag.webmcp || {};
  row(
    "WebMCP",
    "in-page tools for browser agents (Chrome/W3C draft)",
    wm.found ? (wm.kind === "bridge" ? "CDN bridge" : "markers found") : "absent",
    wm.found ? "ok" : "off",
    wm.kind === "bridge" ? "an injected loader proxies this origin's MCP server into the page: " + wm.marker : wm.marker,
  );
  const card = ag.agentCard || {};
  row(
    ".well-known/agent-card.json",
    "A2A agent card: who this agent is, what it offers",
    card.present ? "found" : card.unknown ? "no answer" : "absent",
    card.present ? "ok" : card.unknown ? "warn" : "off",
    card.detail || card.note,
  );
  const mn = ag.mdNegotiation || {};
  row(
    "Accept: text/markdown",
    "content negotiation: the same URL, re-served for machines",
    mn.supported ? "supported" : mn.error ? "no answer" : "no",
    mn.supported ? "ok" : mn.error ? "warn" : "off",
    mn.supported ? "content-type flips to " + mn.contentType : mn.note || (mn.contentType ? "stays " + mn.contentType : ""),
  );
  const oa = ag.openapi || {};
  row(
    "/openapi.json",
    "OpenAPI: the build-time API contract",
    oa.present ? "found" : oa.unknown ? "no answer" : "absent",
    oa.present ? "ok" : oa.unknown ? "warn" : "off",
    oa.detail || oa.note,
  );
  const cat = ag.apiCatalog || {};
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
  const st = ag.strategy || {};
  const stBadge =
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

export function lensDiscovery(ctx: LensPanelsContext): string {
  const { data, kit } = ctx;
  const { esc, section, pre } = kit;
  const dsc = data.discovery;
  if (!dsc) return '<div class="lx-empty">No origin to probe.</div>';
  let out = '<div class="lx-cap" style="margin-bottom:10px">Probed at the site root: <b>' + esc(dsc.origin) + "</b></div>";
  out += doorsSection(ctx);

  const file = (label: string, obj: any, caption: string, extra?: string) => {
    const b = obj && obj.ok ? { text: "found", kind: "ok" } : { text: obj && obj.status ? String(obj.status) : "absent", kind: "off" };
    const inner =
      obj && obj.ok
        ? (extra || "") + pre((obj.body || "").slice(0, 12000) + (obj.truncated ? "\n\n[... truncated]" : ""), true)
        : '<div class="lx-none">' + (obj && obj.error ? esc(obj.error) : "not present") + "</div>";
    return section(label, b, caption, inner);
  };

  let sitemapExtra = "";
  if (dsc.sitemapXml && dsc.sitemapXml.ok) {
    const locs = (dsc.sitemapXml.body.match(/<loc>/gi) || []).length;
    const isIndex = /<sitemapindex/i.test(dsc.sitemapXml.body);
    sitemapExtra = '<div class="lx-cap">' + locs + (isIndex ? " child sitemaps" : " URLs") + " listed.</div>";
  }

  out += file("robots.txt", dsc.robotsTxt, "1994. The oldest crawler contract: who may fetch what.");
  out += file("sitemap.xml", dsc.sitemapXml, "2005, Google/Yahoo/Microsoft. The XML list of every URL worth crawling.", sitemapExtra);
  out += file("llms.txt", dsc.llmsTxt, "2024. A curated map of a site written for language models.");
  if (dsc.llmsFullTxt && dsc.llmsFullTxt.ok) out += file("llms-full.txt", dsc.llmsFullTxt, "2024. The expanded llms.txt: full text inlined for models.");

  const am = dsc.agentsMd || {};
  const amCaption = "2025. Plain-Markdown instructions for an agent working with this service, the CLI era's answer to “where's the contract.”";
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

  const feeds = dsc.feeds || [];
  const feedsInner = feeds.length
    ? '<div class="lx-tags">' +
      feeds
        .map((f: any) => {
          const label = esc(f.type || "feed") + " &middot; " + esc(f.href);
          return /^https?:\/\//i.test(f.href)
            ? '<a class="lx-tag" href="' + esc(f.href) + '" target="_blank" rel="noopener">' + label + "</a>"
            : '<span class="lx-tag">' + label + "</span>";
        })
        .join("") +
      "</div>"
    : '<div class="lx-none">none advertised in &lt;head&gt;</div>';
  out += section(
    "Feeds (RSS / Atom)",
    feeds.length ? { text: String(feeds.length), kind: "ok" } : { text: "none", kind: "off" },
    'The 2000s syndication web. Declared via <link rel="alternate">.',
    feedsInner,
  );

  return out;
}
