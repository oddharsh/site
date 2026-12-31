// lens-readiness.js — the Agent-ready? tab renderer and copy-fix bindings,
// loaded lazily by lens.js when the visitor opens the Readiness tab.
import type { LensUiKit } from "./lens-kit.js";

// "Who actually reads this" — the mid-2026 consumption reality behind each
// readiness surface, so the rubric reads as a market map, not a compliance
// checklist. Publication is not consumption; that gap is the argument.
const CONSUMPTION: Record<string, string> = {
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

// Fix copy only. Labels come off the worker's readiness item (LENS_READINESS_META).
const READINESS_FIX: Record<string, string> = {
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

/* oxlint-disable-next-line no-restricted-syntax -- narrow union of string key or item record */
const asText = (v: unknown): string | null => (typeof v === "string" && v !== "" ? v : null);

export function readinessCopy(itemOrKey: any): { label: string; fix: string } {
  const key = asText(itemOrKey) ?? (itemOrKey && itemOrKey.key) ?? "";
  const label = (itemOrKey && itemOrKey.label) || key || "check";
  return { label, fix: READINESS_FIX[key] || "Inspect this surface and publish the expected machine-readable contract." };
}

function readinessPolicy(data: any, bot: any) {
  const rows = (data.terms && data.terms.scoreboard) || [];
  return rows.filter((r: any) => r.ua === bot.key)[0] || null;
}

function readinessBotState(bot: any): { text: string; kind: string } {
  if (bot.error) return { text: "unknown", kind: "warn" };
  if (bot.challenge) return { text: bot.wall && bot.wall.p != null ? "wall (Clef " + bot.wall.p.toFixed(2) + ")" : "challenge", kind: "warn" };
  if (bot.blocked) return { text: (bot.status || "blocked") + " blocked", kind: "warn" };
  if (bot.status >= 200 && bot.status < 400) return { text: bot.status + " " + (bot.contentType || "readable"), kind: "ok" };
  return { text: String(bot.status || "unknown"), kind: "warn" };
}

function readinessSource(esc: LensUiKit["esc"], index: number, title: string, value: string, caption: string, details: string[], state: string): string {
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
    (details && details.length ? "<ul>" + details.map((detail) => "<li>" + detail + "</li>").join("") + "</ul>" : "") +
    "</div>"
  );
}

export interface LensReadinessContext {
  data: any;
  cloudflareData: any;
  cloudflareBusy: boolean;
  readerData: any;
  readerBusy: boolean;
  levelWhy: string;
  projection: { score: number; labels: string[] } | null;
  readinessStatus: (item: any) => { text: string; kind: string };
  kit: LensUiKit;
}

function compositeReadiness(ctx: LensReadinessContext, r: any): string {
  const { cloudflareData, cloudflareBusy, readerData, readerBusy, kit } = ctx;
  const { esc } = kit;
  const field = r.field || {};
  const fieldScore = Number.isFinite(field.overall) ? field.overall : null;
  const cfScore = cloudflareData && cloudflareData.available && Number.isFinite(cloudflareData.score) ? cloudflareData.score : null;
  const recovery = readerData && readerData.ok && readerData.recovery;
  const recoveryScore = recovery && Number.isFinite(recovery.overall) ? recovery.overall : null;
  const complete = cfScore != null && fieldScore != null && recoveryScore != null;
  const overall = complete ? Math.round((cfScore + fieldScore + recoveryScore) / 3) : null;

  const cloudflareValue = cloudflareBusy ? "checking…" : cfScore == null ? "—" : esc(cfScore) + "<span>/100</span>";
  const cloudflareCaption = cloudflareBusy
    ? "Asking Cloudflare's public scanner for its independent standards level."
    : cfScore == null
      ? esc((cloudflareData && cloudflareData.error) || "Cloudflare's independent score is unavailable.")
      : '<a href="' +
        esc(cloudflareData.sourceUrl || "https://isitagentready.com/") +
        '" rel="noopener">Cloudflare Agent Readiness</a> · Level ' +
        esc(cloudflareData.level) +
        "/5" +
        (cloudflareData.levelName ? " · " + esc(cloudflareData.levelName) : "");
  const fieldDetails = (field.components || []).map(
    (component: any) => "<b>" + esc(component.label) + ":</b> " + (Number.isFinite(component.score) ? esc(component.score) + "/100" : "unknown"),
  );
  const recoveryDetails = recovery ? (recovery.checks || []).map((check: any) => (check.pass ? "&#10003; " : "&#10005; ") + esc(check.label)) : [];

  const sources =
    '<div class="lx-composite-sources">' +
    readinessSource(
      esc,
      1,
      "Cloudflare standards",
      cloudflareValue,
      cloudflareCaption,
      [],
      cloudflareBusy ? "is-waiting" : cfScore == null ? "is-missing" : "is-ready",
    ) +
    readinessSource(
      esc,
      2,
      "Lens field evidence",
      fieldScore == null ? "—" : esc(fieldScore) + "<span>/100</span>",
      "Observed here: an identified fetch, six named bot samples, a usable body, and a machine door.",
      fieldDetails,
      fieldScore == null ? "is-missing" : "is-ready",
    ) +
    readinessSource(
      esc,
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
  const formula =
    '<div class="lx-composite-formula"><b>' +
    (cfScore == null ? "?" : esc(cfScore)) +
    "</b> + <b>" +
    (fieldScore == null ? "?" : esc(fieldScore)) +
    "</b> + <b>" +
    (recoveryScore == null ? "?" : esc(recoveryScore)) +
    "</b> <span>÷ 3</span> = <strong>" +
    (overall == null ? "unfinished" : esc(overall) + "/100") +
    "</strong></div>";
  const hero =
    '<div class="lx-readiness-hero lx-composite-hero"><div class="lx-readiness-number">' +
    (overall == null ? "—" : esc(overall)) +
    "<span>/100</span></div>" +
    '<div><div class="lx-readiness-kicker">Composite agent access</div><div class="lx-readiness-level"><b>' +
    (complete ? "Three independent views agree to make this number." : "Waiting for all three independent views.") +
    "</b></div>" +
    '<div class="lx-cap">Equal thirds. If one source fails, the score stays unfinished.</div></div></div>';
  return hero + sources + formula;
}

function needReadiness(kit: LensUiKit, need: any): string {
  if (!need) return "";
  const { esc, section, badge, glossify } = kit;
  const state = (c: any) =>
    c.status === "pass"
      ? badge("pass", "ok")
      : c.status === "neutral"
        ? badge("not measured", "off")
        : c.status === "partial"
          ? badge(Math.round(c.credit * 100) + "%", "warn")
          : badge(c.status === "unknown" ? "unknown" : "fix", "warn");
  const rows = (checks: any[]) =>
    '<div class="lx-readiness-checks">' +
    checks
      .map(
        (c) =>
          '<div class="lx-readiness-check" data-status="' +
          esc(c.status) +
          '"><div class="lx-readiness-check-top"><b>' +
          glossify(esc(c.label)) +
          "</b>" +
          state(c) +
          '</div><div class="lx-readiness-detail">' +
          glossify(esc(c.detail || "")) +
          "</div></div>",
      )
      .join("") +
    "</div>";
  const e = need.essential;
  const rc = need.recommended;
  const b = need.bonus;
  const pools =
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
  const surfaces =
    '<ul class="lx-why">' +
    need.surfaces.map((s: any) => "<li>" + (s.applies ? "&#10003; " : "&#8211; ") + "<b>" + esc(s.label) + "</b>: " + esc(s.why) + "</li>").join("") +
    "</ul>";
  const past = (need.beyondNeed || []).concat(need.skip || []);
  const pastHtml = past.length
    ? '<div class="lx-next-actions lx-need-skip">' +
      past.map((p: any) => "<div><b>" + esc(p.label) + "</b><span>" + esc(p.why) + "</span></div>").join("") +
      "</div>"
    : '<div class="lx-none">Nothing here is built past need.</div>';
  const head =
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
      { text: need.surfaces.filter((s: any) => s.applies).length + " surfaces" },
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

export function lensReadinessBody(ctx: LensReadinessContext): string {
  const { data, levelWhy, projection, readinessStatus, kit } = ctx;
  const { esc, section, badge, glossify } = kit;
  const r = data.readiness;
  if (!r) return '<div class="lx-empty">Readiness checks were unavailable for this origin.</div>';
  const skipped: Record<string, string> = Object.create(null);
  ((r.need && r.need.skip) || []).forEach((s: any) => {
    skipped[s.key] = s.why;
  });
  const levelKind = r.level >= 5 ? "ok" : r.level >= 3 ? "" : "warn";
  const score = compositeReadiness(ctx, r);

  const cats =
    '<div class="lx-readiness-cats">' +
    (r.categories || [])
      .map((c: any) => {
        const isSkipped = c.total === 0 && c.checkCount > 0;
        return (
          '<div class="lx-readiness-cat' +
          (isSkipped ? " is-skipped" : "") +
          '"><div><b>' +
          esc(c.label) +
          "</b><span>" +
          (c.countInScore ? c.passed + "/" + c.total : "optional") +
          "</span></div><strong>" +
          (isSkipped ? "—" : c.score) +
          "</strong></div>"
        );
      })
      .join("") +
    "</div>";

  const checks = Object.keys(r.checks || {}).map((key) => r.checks[key]);
  const checkHtml =
    '<div class="lx-readiness-checks">' +
    checks
      .map((item: any, i: number) => {
        const state = readinessStatus(item);
        const copy = readinessCopy(item);
        const fix = copy.fix;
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
        const consume = CONSUMPTION[item.key] ? '<div class="lx-readiness-consume">Who reads it: ' + glossify(esc(CONSUMPTION[item.key])) + "</div>" : "";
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

  const bots = r.botViews || [];
  const controlIn = bots.some((b: any) => b.role === "control" && b.status >= 200 && b.status < 400 && !b.blocked && !b.challenge);
  const anyControl = bots.some((b: any) => b.role === "control");
  const botHtml = bots.length
    ? (anyControl && !controlIn
        ? '<div class="lx-bot-caveat">No control identity got a readable response, so every row below reports this origin refusing <em>us</em> rather than refusing a crawler by name. Read them as unmeasured.</div>'
        : "") +
      '<table class="lx-bot-matrix"><tr><th>identity</th><th>robots policy</th><th>sampled GET</th><th>what this enables</th></tr>' +
      bots
        .map((bot: any) => {
          const isControl = bot.role === "control";
          const policy = isControl ? null : readinessPolicy(data, bot);
          const actual = readinessBotState(bot);
          const implication = isControl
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
            (isControl ? '<span class="na">n/a</span>' : badge(policy ? policy.verdict : "not scored", policy && policy.verdict === "allow" ? "ok" : "warn")) +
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

  const gaps: string[] = [];
  const c = r.checks || {};
  if (c.markdownNegotiation && c.markdownNegotiation.status !== "pass")
    gaps.push("Agents pay the HTML/token tax because this URL does not negotiate a clean machine representation.");
  if (data.structured && !(data.structured.jsonld || []).length && c.apiCatalog && c.apiCatalog.status !== "pass")
    gaps.push("A machine can read the page, but it has no stable entity graph or declared action catalog to validate.");
  if (data.agent && data.agent.strategy && !data.agent.strategy.action.length)
    gaps.push("Reading is possible; acting is not declared. An agent must drive the human page and guess at side effects.");
  if (!gaps.length) gaps.push("The main access surfaces are published. Inspect the individual checks for the remaining edge cases and bot-specific policy.");
  const gapHtml = '<ul class="lx-why">' + gaps.map((g) => "<li>" + esc(g) + "</li>").join("") + "</ul>";
  const nextActions = (r.nextActions || []).filter((a: any) => !skipped[a.key]);
  const next = nextActions.length
    ? '<div class="lx-next-actions">' +
      nextActions
        .map((a: any) => {
          const copy = readinessCopy(a);
          return "<div><b>" + esc(copy.label) + "</b><span>" + esc(copy.fix) + "</span></div>";
        })
        .join("") +
      "</div>"
    : '<div class="lx-none">No scored fixes are waiting.</div>';
  let localMirror =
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
    needReadiness(kit, r.need) +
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

function copyText(text: string, button: Element | null): void {
  const live = document.getElementById("lx-copy-status");
  const say = (msg: string) => {
    if (live) live.textContent = live.textContent === msg ? msg + "\u00A0" : msg;
    if (!button) return;
    const old = button.textContent;
    button.textContent = msg;
    setTimeout(() => {
      button.textContent = old;
    }, 1400);
  };
  const done = () => say("Copied");
  if (navigator.clipboard && navigator.clipboard.writeText) void navigator.clipboard.writeText(text).then(done, () => say("Copy failed"));
  else {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    try {
      document.execCommand("copy");
      done();
    } catch {
      // execCommand throws where clipboard access is blocked; done() never runs, so the button keeps its label.
    }
    ta.remove();
  }
}

export function bindReadinessActions(machineBody: HTMLElement, data: any): void {
  machineBody.querySelectorAll(".lx-copy-fix").forEach((button) => {
    button.addEventListener("click", () => {
      copyText(button.getAttribute("data-fix") || "", button);
    });
  });
  const all = machineBody.querySelector(".lx-copy-all");
  if (all)
    all.addEventListener("click", () => {
      const fixes = Array.from(machineBody.querySelectorAll(".lx-readiness-check[data-status='fail']"), (row) => {
        return "- " + row.getAttribute("data-label") + ": " + row.getAttribute("data-fix");
      });
      copyText("Lens readiness fixes for " + (data.finalUrl || data.url) + "\n\n" + fixes.join("\n"), all);
    });
}
