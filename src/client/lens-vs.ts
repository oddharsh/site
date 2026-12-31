// lens-vs.js — head-to-head comparison renderer for /lens, loaded lazily
// by lens.js in parallel with /lens/compare.json when entering vs mode.
import type { LensUiKit } from "./lens-kit.js";

const VS_SURFACES: ReadonlyArray<[string, string]> = [
  ["llms", "llms.txt"],
  ["markdown", "markdown negotiation"],
  ["mcp", "MCP"],
  ["agentCard", "an agent card"],
  ["apiCatalog", "an API catalog"],
];

export interface LensVsContext {
  vsHost: (u: string) => string;
  vsLevelBadge: (s: any) => string;
  kit: LensUiKit;
}

function vsColumn(s: any, source: string | undefined, ctx: LensVsContext): string {
  const { vsHost, vsLevelBadge, kit } = ctx;
  const { esc, bytes, fmtTok, fmtUsd, httpText, term } = kit;
  const host = vsHost(s.finalUrl || s.url);
  const deferred = source === "deferred" || !!(s.phases && s.phases.discoveryDeferred);
  const measured = !deferred && source !== "none" && !(s.phases && s.phases.discovery === false);
  const pub = VS_SURFACES.filter((x) => s.surfaces && s.surfaces[x[0]])
    .map((x) => '<span class="lx-tag">' + esc(x[1]) + "</span>")
    .join("");
  let surfaces =
    pub ||
    (measured && s.surfaces
      ? '<span class="lx-none">no machine surfaces published</span>'
      : '<span class="lx-none">not measured in this comparison' +
        (deferred ? ", deferred to stay under the subrequest cap; compare again to fill it in" : "") +
        "</span>");
  const refused = source === "refused" || !!(s.phases && s.phases.subrequestCap);
  if (refused)
    surfaces +=
      '<div class="lx-cap" style="margin-top:4px">The subrequest cap refused some of this side\'s probes, so those checks read as unknown rather than absent.</div>';
  const cost = s.cost
    ? "~" + fmtTok(s.cost.tokens) + " " + term("token", "tokens") + " &middot; " + fmtUsd(s.cost.usdPerRead) + "/read"
    : "no cost model (non-HTML)";
  const rows = [
    ["response", esc((s.status == null ? "?" : s.status) + " " + httpText(s.status || 0))],
    ["terms", esc(measured ? s.tier || "unknown" : "not measured")],
    ["agent doors", esc(measured && s.doors != null ? String(s.doors) : "not measured")],
    ["one model read", cost],
    ["payload", esc(bytes(s.bytes))],
    ["words", esc(String(s.wordCount || 0))],
  ]
    .map((row) => "<tr><td>" + esc(row[0]) + "</td><td>" + row[1] + "</td></tr>")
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
    vsLevelBadge(s) +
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

export function renderVsHtml(payload: any, ctx: LensVsContext): string {
  const { vsHost, kit } = ctx;
  const { esc } = kit;
  if (!payload || !payload.ok) {
    return '<div class="lx-empty">' + esc((payload && payload.error) || "The comparison did not run.") + "</div>";
  }
  const L = payload.left;
  const R = payload.right;
  const src = payload.discovery || {};
  let headline = "";
  if (L && R && L.readiness != null && R.readiness != null) {
    const win = L.readiness >= R.readiness ? L : R;
    const lose = win === L ? R : L;
    const extras = VS_SURFACES.filter((x) => win.surfaces && win.surfaces[x[0]] && !(lose.surfaces && lose.surfaces[x[0]])).map((x) => x[1]);
    const spread =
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
  return (
    '<div class="lx-vs-note">Two sites, one rubric, same evidence rules. Every number here links back to a full scan.</div>' +
    '<div class="lx-vs-grid">' +
    vsColumn(L || {}, src.left, ctx) +
    vsColumn(R || {}, src.right, ctx) +
    "</div>" +
    headline
  );
}
