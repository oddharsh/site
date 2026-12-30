// Serendipity serves event pages and MCP tools over env.SERENDIPITY_DB.
// The root site Worker dispatches /serendipity/* here. Scheduled sync and
// secret-gated actions update the pool; HTML and MCP share the query layer.

// The desktop partial the rest of the site ships. serendipity is staged beside
// public/ in .build with the same relative layout as the source tree, so this
// one path resolves in both. The markup is in the document and nav.js only
// wires behavior, as on every other page; letting nav.js build the desktop after
// load gave curl and JS-off visitors no desktop and everyone else a shell pop.

import { DESKTOP_CHROME, DESKTOP_HOLD, DESKTOP_TOP } from "../src/worker/lib/desktop.ts";
import { fetchFollowingPublicRedirects, privateHostBlocked } from "../src/worker/lib/public-fetch.ts";
import { BOT_UA } from "../src/worker/lib/botauth.ts";
import { asText } from "../src/worker/lib/parse.ts";
import { cappedRequestBody, esc, httpUrl, methodGuard } from "../src/worker/lib/http.ts";
import { shareMeta } from "../src/worker/lib/chrome.ts";
import { sign, verify } from "../src/worker/lib/sign.ts";
import { twinFor } from "../src/worker/lib/twins.ts";
import { titleBar } from "../src/worker/lib/window.ts";
import { unsafeHtml } from "../src/worker/lib/html.ts";
import { island, islandResponse, islandScript } from "../src/worker/lib/island.ts";
import { noteFailure } from "../src/worker/lib/failure-note.ts";
import { CACHE_EMPTY, CACHE_STATIC, mcpBatchRefusal, mcpCorsHeaders, mcpError, mcpHttpStatus, mcpRequest, mcpServer } from "../src/worker/lib/mcp-protocol.ts";
import { previewToolRefusal } from "../src/worker/lib/preview.ts";
import { attendeeScore } from "./attendees.ts";
import { db, dashboardSchedule, dashboardCards, queryEvent, queryEventAttendees, queryContributors, countContributors } from "./queries.ts";
import { LIST_CAP, syncEvents, addEventsByLink } from "./luma.ts";
import { handleTag, extractCompanies, classifyRoles, handleBioPass, handleEnrich } from "./enrichment.ts";
import { handleSyncDescriptions, handleSync, readSyncHealth, syncHealthLine } from "./sync.ts";
import { MCP_TOOLS, mcpCallTool } from "./mcp-tools.ts";

// Preserve the entry point used by the Worker, build tools and contract tests.
export { ROLE_TIERS, roleTier, rolePoints, attendeeScore } from "./attendees.ts";
export { type CompanySource, withCompanies, type RoleSource, withRoles } from "./queries.ts";
export { cookieJar, SERENDIPITY_SYNC_LIMITS, fetchEventGuests, mayPruneRoster, parseGuestSyncMark, staleGuestIds } from "./luma.ts";
export { ATTENDEE_BIO_INDEX_DDL, tagEvents, extractCompanies, classifyRoles, enrichBatchLimit } from "./enrichment.ts";
export { adminRefusal } from "./admin.ts";
export {
  guestSweepBudget,
  type EnrichFetch,
  dispatchEnrich,
  dispatchTag,
  dispatchBioPass,
  selectCronGuestEvents,
  SYNC_SCHEDULE,
  scheduleIntervalMs,
  SYNC_STALE_MS,
  SYNC_ATTEMPT_KEY,
  SYNC_OK_KEY,
  type SyncRecord,
  summarizeSync,
  syncSpanAttrs,
  readSyncHealth,
  syncHealthLine,
  cronSerendipity,
} from "./sync.ts";
export { MCP_TOOLS, serendipityFindEvents } from "./mcp-tools.ts";

const PREFIX = "/serendipity";

// ── tiny helpers ────────────────────────────────────────────────────────────
const html = (status, body) => new Response(body, { status, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });

function banner(msg) {
  if (!msg) return "";
  const cls = /fail|error|missing|bad|invalid/i.test(msg) ? "err" : /synced|thanks|contributing|refreshed/i.test(msg) ? "ok" : "";
  return `<div class="banner ${cls}">${esc(msg)}</div>`;
}

// stable initials-avatar (no external images → CSP-clean + light). hue from name.
// exported for contract-serendipity-avatar-initials.test.ts
export function avatar(name, size = 30) {
  const initials =
    (name || "?")
      .trim()
      .split(/\s+/)
      .slice(0, 2)
      .map((w) => [...w][0] || "")
      .join("")
      .toUpperCase() || "?";
  let h = 0;
  for (const ch of name || "") h = (h * 31 + ch.charCodeAt(0)) % 360;
  return `<span class="ava" style="--ab:oklch(72% 0.13 ${h});width:${size}px;height:${size}px;font-size:${Math.round(size * 0.4)}px" aria-hidden="true">${esc(initials)}</span>`;
}

// relativeTime and eventDate are Date-only on purpose. They carried a Temporal
// branch behind `typeof Temporal !== "undefined"`, which never ran in
// production (workerd ships V8's Temporal switched off, with no compat flag to
// turn it on) and would have run the day Cloudflare flipped it. That already
// happened once: cloudflare/workerd#6907 exposed a Temporal whose clock read
// epoch 0, which would have put every past event here at "today". A vendor
// switch should not be able to change which code path renders a page, so a
// watch reports the flip instead (`workerd-exposes-temporal`,
// tools/lib/upstream-watches.ts).
function relativeTime(date) {
  const days = Math.floor((Date.now() - date.getTime()) / 86400000);
  if (days <= 0) return "today";
  if (days === 1) return "yesterday";
  if (days < 7) return `${days}d ago`;
  if (days < 35) return `${Math.floor(days / 7)}w ago`;
  if (days < 365) return `${Math.floor(days / 30)}mo ago`;
  return `${Math.floor(days / 365)}y ago`;
}

// Normalize zoneless source dates as UTC on the server, so browsers receive
// an unambiguous instant. The client localizes the same <time> on the dashboard
// and event page; cached HTML and visitors without JavaScript retain labeled UTC.
function eventDate(s): Date | null {
  if (!s) return null;
  const z = String(s).replace(" ", "T");
  const d = new Date(/T\d/.test(z) && !/[zZ]|[+-]\d{2}:?\d{2}$/.test(z) ? z + "Z" : z);
  return isNaN(d.getTime()) ? null : d;
}

// toLocaleDateString and toLocaleTimeString with options build a new
// Intl.DateTimeFormat per call, and every dashboard card called both: about
// 3.4 ms of the events island's cold render under node, against the real pool
// (2026-10-09). A cached formatter's format() is the same string by spec, since
// both shapes name their own fields and so take no defaults (cal's slotLabels
// rests on the same reasoning). Built on first use, so a request that renders
// no event never pays for them.
let eventFormats: { day: Intl.DateTimeFormat; clock: Intl.DateTimeFormat; description: Intl.DateTimeFormat } | undefined;
const eventFormat = () =>
  (eventFormats ??= {
    day: new Intl.DateTimeFormat("en-US", { weekday: "short", month: "short", day: "numeric", timeZone: "UTC" }),
    clock: new Intl.DateTimeFormat("en-US", { hour: "numeric", minute: "2-digit", timeZone: "UTC", timeZoneName: "short" }),
    description: new Intl.DateTimeFormat("en-US", { month: "long", day: "numeric", year: "numeric", timeZone: "UTC" }),
  });

function eventTime(d: Date | null): string {
  if (!d) return "date TBD";
  const { day: dayFormat, clock: clockFormat } = eventFormat();
  const day = dayFormat.format(d);
  const clock = clockFormat.format(d);
  return `<time data-event-time datetime="${d.toISOString()}">${esc(day)} · ${esc(clock)}</time>`;
}

// One event's meta description: what it is, when, where, and how many are
// going, from the same fields the page prints. Plain text, since eventTime()
// returns markup, and the date carries its year because a search result has no
// calendar around it.
function eventDescription(ev, d: Date | null, going: number): string {
  const when = d ? eventFormat().description.format(d) : "date TBD";
  const name = ev.name.length > 80 ? ev.name.slice(0, 79).trimEnd() + "…" : ev.name;
  const where = ev.location ? ` at ${ev.location}` : "";
  const who = going ? ` ${going} ${going === 1 ? "person is" : "people are"} going.` : "";
  return `${name}, ${when}${where}.${who} From Serendipity, a shared pool of events worth going to.`;
}

const EVENT_SCRIPT = '<script type="module" src="/serendipity.js"></script>';

// ── identity: a long-lived per-browser uid cookie (Web Crypto, edge-native) ──
export const UID_COOKIE = "serendipity-uid";
// two years; /privacy prints this number
export const UID_COOKIE_MAX_AGE_S = 63072000;
function readUid(request) {
  const m = (request.headers.get("cookie") || "").match(/(?:^|;\s*)serendipity-uid=([0-9a-f]+)/);
  return m ? m[1] : null;
}
function mintUid() {
  const b = new Uint8Array(24);
  crypto.getRandomValues(b);
  return b.toHex();
}
function uidCookie(uid) {
  return `${UID_COOKIE}=${uid}; Path=${PREFIX}; HttpOnly; Secure; SameSite=Lax; Max-Age=${UID_COOKIE_MAX_AGE_S}`;
}

// ── page shell: shared Luna chrome plus serendipity-specific layout ─────────
function shellCss() {
  return `/*min*/
  *{box-sizing:border-box}
  html,body{margin:0;padding:0;min-height:100%}
  /* NO -webkit-font-smoothing: the rest of the site renders at the browser
     default (auto/subpixel) for period-correct heavier text. serendipity was the
     only page forcing antialiased, which thinned the SHARED nav.js taskbar/clock
     it inherits — a visibly lighter clock here. It also caused a weight-swap
     flash of the clock + tray sleeve on every nav into/out of this page, back
     when a View Transition pinned the old taskbar snapshot against the live new
     one; that transition is gone, the mismatch reason is not. Match the site. */
  body{font-family:var(--font-ui);font-size:12px;line-height:1.5;color:oklch(16% 0 0);font-variant-numeric:tabular-nums;text-wrap:pretty}
  a{color:var(--link);text-decoration:underline}
  a:hover{color:oklch(60% 0.25 29)}
  h1,h2,h3{font-family:var(--font-caption);margin:0}
  /* the window is body-level, like every lunaPage window, so nav.js wires it
     (drag, maximize, Back/Forward, close-to-home). It sat inside a .wrap until
     2026-09-30, which put it outside that model; the wrap's 980px less its 12px
     side padding is the measure it keeps here. */
  :root{--axp-maxw:956px}
  /* windows are resizable now, so stack the master-detail on WINDOW width, not
     just viewport. container query keys on .window; the @media below stays as the
     viewport / no-container-support fallback. */
  .window{max-width:var(--axp-maxw);container:serendipity-win / inline-size}
  .body{display:flex;min-height:520px}
  @container serendipity-win (max-width:560px){.body{flex-direction:column}.pane{width:auto;border-right:0;border-bottom:2px solid #7a96c8}}
  /* under the shared OS-window model nav.js scrolls .window>.body; for this
     master-detail layout, scroll the main .content instead so the sidebar
     fills the full window height (no mid-scroll cutoff / "weird spot"). */
  .window>.body{overflow:hidden !important}
  .body>.content{overflow:auto;min-height:0}
  .pane{width:200px;flex:0 0 auto;border-right:2px solid #7a96c8;background:linear-gradient(180deg,oklch(90% 0.055 245),var(--slate-92-b));padding:12px}
  .pane .brand{display:block;padding:2px 4px 10px;color:oklch(16% 0 0);text-decoration:none}
  .pane .brand b{font:600 16pt var(--font-caption);display:block;line-height:1}
  .pane .brand span{font-size:10px;color:oklch(45% 0.01 250)}
  .pane-head{font:bold var(--text-micro) var(--font-caption);color:#fff;padding:3px 10px;border-radius:3px 3px 0 0;text-shadow:0 1px 1px rgba(0,30,90,.5);background:linear-gradient(180deg,oklch(66% 0.16 255),oklch(54% 0.20 260))}
  .pane-body{border:1px solid #bcd0ec;border-top:0;background:rgba(255,255,255,.55);padding:4px;display:flex;flex-direction:column}
  .pane-body a{padding:3px 8px;border-radius:0;text-decoration:none;color:var(--link)}
  .pane-body a:hover{background:var(--blue-55);color:#fff}
  .pane-body a.current{background:#3a6ea5;color:#fff;font-weight:bold}
  .pane .foot{margin-top:14px;padding-top:8px;border-top:1px solid #a8c0e0;font-size:10px;color:oklch(45% 0.01 250)}
  .content{flex:1;min-width:0;padding:22px 26px}
  h1.page{font-size:19pt;font-weight:bold;color:oklch(33% 0.10 255);margin:0 0 2px;letter-spacing:-.01em;overflow-wrap:anywhere}
  .lede{color:oklch(40% 0.01 250);font-size:11px;margin:0 0 16px;max-width:62ch}
  hr.sep{border:0;border-top:1px solid oklch(85% 0.03 250);margin:14px 0}
  .grp{font:bold var(--text-micro) var(--font-caption);text-transform:uppercase;letter-spacing:.06em;color:oklch(45% 0.02 255);margin:18px 0 8px}
  /* event card — sunken-bevel list item */
  .ev{display:block;text-decoration:none;color:inherit;border:1px solid oklch(80% 0.035 250);border-top-color:oklch(70% 0.05 250);border-left-color:oklch(70% 0.05 250);background:#fff;padding:10px 12px;margin:0 0 7px;border-radius:0;content-visibility:auto;contain-intrinsic-size:auto 66px}
  .ev:hover{border-color:oklch(50% 0.18 263);background:oklch(98% 0.02 250)}
  .ev .nm{font-weight:bold;color:oklch(20% 0.02 255);font-size:13px}
  .ev .meta{color:oklch(45% 0.01 250);font-size:11px;margin-top:2px}
  .ev .row{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-top:6px}
  .count{font-size:11px;color:oklch(42% 0.02 255)}
  .badge{display:inline-block;font:bold 9px var(--font-ui);padding:1px 6px;border:1px solid;border-radius:0;text-transform:uppercase;letter-spacing:.04em}
  .badge.via{background:oklch(96% 0.02 250);color:oklch(42% 0.03 255);border-color:oklch(80% 0.04 250);font-weight:normal;text-transform:none;overflow-wrap:anywhere}
  .badge.past{background:var(--grey-95);color:var(--ink-quiet);border-color:oklch(78% 0 0)}
  .badge.browsed{background:oklch(95% 0.03 75);color:oklch(46% 0.08 60);border-color:oklch(83% 0.06 75);font-weight:normal;text-transform:none}
  .ev.disc{opacity:.5;background:oklch(98.5% 0 0)}
  .ev.disc:hover{opacity:1}
  /* attendee row */
  .alist{border:1px solid oklch(80% 0.035 250);border-radius:0;background:#fff}
  .att{display:flex;align-items:center;gap:10px;padding:8px 12px;border-top:1px solid var(--slate-92)}
  .att:first-child{border-top:0}
  /* Rows past the 24th skip layout and paint until they near the screen. The first
     24 fill a 1440px-tall window at 47px each and draw at their real height in the
     first frame (gotcha 103). The stand-ins are the two usual content heights: the
     30px avatar alone, or 18px of name over 16.5px of role.
     Chromium only, which is what the -webkit-app-region test selects. Measured
     2026-12-26: WebKit 27.2 and Firefox 159 drop a skipped row's text from the
     accessibility tree, so a screen reader loses the guest's name, and WebKit
     anchors nothing to skipped content, so a name that wraps slides the list
     (webkit.org/b/335846). Chrome 159 keeps the text and holds the reader's place. */
  @supports (-webkit-app-region:drag){.att:nth-child(n+25){content-visibility:auto;contain-intrinsic-size:auto 30px}.att:nth-child(n+25):has(.sub){contain-intrinsic-size:auto 34.5px}}
  .ava{display:inline-flex;align-items:center;justify-content:center;border-radius:0;background:var(--ab);color:#fff;font-weight:bold;flex:0 0 auto;text-shadow:0 1px 1px rgba(0,0,0,.3)}
  /* contrast-color() (Safari 26 + Firefox) auto-picks black/white per hue — fixes
     low-contrast white initials on light hues (yellow/green ~90-150). Chrome lacks
     it today, so it falls back to the #fff above. */
  @supports (color: contrast-color(red)){ .ava{ color:contrast-color(var(--ab)); text-shadow:none } }
  /* event description, collapsed-but-findable. hidden="until-found" keeps the text
     in the DOM (Ctrl-F + #:~:text= deep-links auto-reveal it on Chrome/Safari) while
     the page stays compact; the button is the manual reveal. The state leaves a
     generated box in layout, so strip its chrome until the browser removes hidden. */
  .evdesc{white-space:pre-wrap;margin:0 0 16px;padding:10px 12px;background:var(--paper-cool);border:1px solid oklch(85% 0.015 250);border-radius:0;font-size:12px;color:oklch(28% 0.01 250);max-width:64ch}
  .evdesc[hidden="until-found"]{margin:0;padding:0;border:0}
  .att .who{min-width:0;flex:1;overflow-wrap:anywhere}
  .att .who .n{font-weight:bold;color:oklch(20% 0.02 255)}
  .att .who .sub{font-size:11px;color:oklch(45% 0.01 250);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
  .att .soc{display:flex;gap:6px;flex:0 0 auto}
  .att .soc a{font-size:10px}
  .empty{text-align:center;color:oklch(50% 0.01 250);padding:34px 12px;border:1px dashed oklch(78% 0.04 250);border-radius:0;background:oklch(98% 0.01 250)}
  .xp-button{display:inline-block;min-width:73px;padding:4px 14px;font:var(--text-2xs)/1.3 var(--font-ui);color:#000;cursor:pointer;border:1px solid var(--slate-67);border-radius:0;text-decoration:none;background:var(--grad-raised)}
  .xp-button:hover{border-color:#e9994a;box-shadow:inset 0 0 0 1px #fdd78b,0 0 3px 1px rgba(255,199,60,.55)}
  .xp-button.primary{color:#fff;border-color:#2c4d7e;font-weight:bold;background:linear-gradient(180deg,#5b9bf0,#3f81e8 12%,var(--blue-55) 50%,#2a64d4 88%,#2a60cc)}
  .note{font-size:11px;color:oklch(42% 0.01 250)}
  code{font-family:var(--font-mono);font-size:11px;background:var(--mist-96);border:1px solid var(--slate-88);padding:0 3px;border-radius:0}
  ol.steps{margin:8px 0;padding-left:20px}ol.steps li{margin:4px 0}
  .xp-field{box-sizing:border-box;width:100%;font-family:var(--font-ui);font-size:11px;color:var(--ink);background:#fff;padding:5px 7px;border:1px solid #7f9db9;border-radius:0;box-shadow:inset 1px 1px 0 rgba(0,0,0,.18),inset -1px -1px 0 #fff;margin:0 0 8px}
  .xp-field:focus{outline:none;border-color:var(--blue-50);box-shadow:inset 1px 1px 0 rgba(0,0,0,.18),inset -1px -1px 0 #fff,0 0 0 1px var(--blue-50)}
  /* field-sizing:content (Chrome + Safari 26) auto-grows the textarea as the cookie
     JSON is pasted, capped so a huge blob can't run off-screen; resize stays manual. */
  textarea.xp-field{font-family:var(--font-mono);resize:vertical;field-sizing:content;min-height:6lh;max-height:60vh}
  .banner{margin:0 0 14px;padding:8px 12px;border:1px solid oklch(62% 0.10 250);background:oklch(95% 0.04 250);border-radius:0;font-size:11px;color:oklch(32% 0.08 250)}
  .banner.ok{border-color:oklch(60% 0.12 145);background:oklch(95% 0.05 145);color:oklch(30% 0.10 145)}
  .banner.err{border-color:oklch(58% 0.16 28);background:oklch(96% 0.04 28);color:oklch(40% 0.16 28)}
  .connected{border:1px solid oklch(60% 0.12 145);background:oklch(96% 0.04 145);border-radius:0;padding:10px 12px;margin:0 0 14px;font-size:11px;color:oklch(28% 0.08 145)}
  /* browse toolbar — client-side search + date-filter chips over the rendered list */
  .toolbar{display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin:0 0 14px}
  .toolbar .search{flex:1;min-width:170px;margin:0}
  .chips{display:flex;gap:4px;flex-wrap:wrap}
  .chip{font:var(--text-micro) var(--font-ui);padding:3px 11px;border:1px solid var(--slate-67);border-radius:0;background:linear-gradient(180deg,#fff,#f3f2ec);color:#222;cursor:pointer}
  .chip.on{color:#fff;border-color:#2c4d7e;font-weight:bold;background:linear-gradient(180deg,#5b9bf0,var(--blue-55) 60%,#2a60cc)}
  .ev[hidden],.grp[hidden]{display:none}
  .toolbar:has(+ [data-island] .empty){display:none}
  .sd-fail{display:none;color:oklch(50% 0.01 250);font-size:11px;margin:0 0 14px}
  #sd-events[data-state="failed"] + .sd-fail{display:block}
  .empty-filter{display:none;color:oklch(50% 0.01 250);padding:24px 12px;border:1px dashed oklch(78% 0.04 250);border-radius:0;background:oklch(98% 0.01 250);text-align:center;font-size:11px}
  /* cursor-following cover tooltip, driven by the shared engine in /hoist.js.
     --x/--y are typed <length> so the translate() positions it with no JS rAF; clamp
     keeps it on-screen. only events with a cover_url get one. The engine owns
     WHEN it shows; this owns what it looks like. */
  @property --x { syntax:"<length>"; inherits:false; initial-value:0px }
  @property --y { syntax:"<length>"; inherits:false; initial-value:0px }
  /* the margin/padding/border/background/inset resets undo the UA popover
     defaults (which set inset:0 and a solid border box); without them the cover
     picks up a stray frame and an off-by-a-corner start position. */
  #ev-tip{position:fixed;z-index:9999;top:0;left:0;right:auto;bottom:auto;display:none;pointer-events:none;
    margin:0;padding:0;border:0;background:none;overflow:visible;width:auto;height:auto;
    transform:translate(clamp(4px,calc(var(--x) + 18px),calc(100vw - 100% - 8px)),clamp(4px,calc(var(--y) + 18px),calc(100vh - 100% - 8px)))}
  /* popover path: the top layer is what stops a cover from being clipped by the
     scrolling content pane. Engines without :popover-open keep the display:none
     above and the engine's inline display:block fallback drives them instead. */
  @supports selector(:popover-open){
    #ev-tip:popover-open{display:block}
    #ev-tip.anchored:popover-open{transition:opacity var(--xp-transition-fade)}
    @starting-style{ #ev-tip.anchored:popover-open{opacity:0} }
  }
  /* keyboard focus tethers instead of tracking (there is no cursor to follow) */
  #ev-tip.anchored{position-anchor:--ev-tip;position-area:bottom span-right;
    top:auto;left:auto;transform:none;margin:6px 0 0;
    position-try-fallbacks:flip-block,flip-inline}
  /* show the WHOLE banner — fixed width, natural aspect (no crop): Luma covers
     often place text/faces near an edge that object-fit:cover would chop. height:
     auto follows the image; max-height caps a rare portrait cover, with contain
     letterboxing inside it (bg fills) rather than distorting. */
  #ev-tip img{display:block;width:300px;height:auto;max-height:340px;object-fit:contain;background:oklch(94% 0.005 240);border:3px solid #fff;outline:1px solid var(--frame);outline-offset:-1px;box-shadow:2px 3px 12px -2px rgba(0,20,90,.55)}
  @media(max-width:640px){.body{flex-direction:column}.pane{width:auto;border-right:0;border-bottom:2px solid #7a96c8}}
`;
}

// The pool's own description, for the dashboard and every page that has none
// of its own. Event pages and the two fixed subpages pass theirs, so a search
// result for one event does not read the same as a result for any other.
const POOL_DESCRIPTION = "A public, shared database of events worth going to and who's going, fed by the collective and queryable by humans and agents.";

function shell(title, currentPath, bodyHtml, head = "", description = POOL_DESCRIPTION) {
  const nav = (href, label) => {
    const full = PREFIX + href;
    const cur = currentPath === full || (href !== "" && currentPath.startsWith(full));
    return `<a href="${full || PREFIX}"${cur ? ' class="current"' : ""}>${label}</a>`;
  };
  // The Markdown twin, where the build wrote one: the same lookup lunaPage makes,
  // since this shell has its own <head>.
  const twin = twinFor(currentPath);
  const twinLink = twin ? `\n<link rel="alternate" type="text/markdown" title="markdown source" href="${esc(twin)}">` : "";
  return `<!doctype html><html lang="en"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover"><meta name="theme-color" content="#2D78BD">
<title>${currentPath === PREFIX ? "aadhar.sh/serendipity" : "aadhar.sh/serendipity/" + esc(title)}</title>
<link rel="icon" type="image/svg+xml" href="/section-icons/serendipity.svg">
<meta name="description" content="${esc(description)}">
<link rel="canonical" href="https://aadhar.sh${esc(currentPath)}">${String(shareMeta({ title: currentPath === PREFIX ? "Serendipity" : title + " · Serendipity", description, path: currentPath }))}${twinLink}
<style>${shellCss()}</style>
<link rel="preload" as="style" href="/luna.css"><link rel="stylesheet" href="/luna.css">${DESKTOP_HOLD}${head}</head><body>${DESKTOP_TOP}
<div class="window">
  ${String(titleBar({ caption: "aadhar.sh/serendipity", closeHref: "/", closeTitle: "back to aadhar.sh" }))}
  <div class="body">
    <nav class="pane">
      <a class="brand" href="${PREFIX}"><b>Serendipity</b><span>collective edition</span></a>
      <div class="pane-head">Places</div>
      <div class="pane-body">
        ${nav("", "Events")}
        ${nav("/contribute", "Contribute")}
        ${nav("/mcp-info", "For agents")}
      </div>
      <div class="foot">
        A public pool of events + who&apos;s going.<br>Search by <a href="https://exa.ai" rel="noopener">Exa</a>.<br>Built by <a href="https://x.com/oddhash" rel="noopener">@oddhash</a>.
      </div>
    </nav>
    <main id="main" class="content">${bodyHtml}</main>
  </div>
</div>${DESKTOP_CHROME}
  <script type="module" src="/nav.js"></script>
</body></html>`;
}

// ── pages ────────────────────────────────────────────────────────────────────
function eventCard(e, isPast) {
  if (e.pending) {
    return `<div class="ev" aria-hidden="true">
    <div class="nm">…</div>
    <div class="meta">…</div>
    <div class="row"><span class="count">…</span></div>
  </div>`;
  }
  // split on the GROUP_CONCAT delimiter (char 31 / unit separator), which can't
  // occur in a label — a plain ", " split shredded any label containing a comma.
  const contributors = (e.contributors || "").split("\x1f").filter(Boolean);
  // first-class = a contributor actually RSVP'd / hosts (user_status 'going');
  // everything else was synced from browsing a feed — demote it (dimmed + a
  // "browsed" badge) so the real events stand out.
  const going = e.user_status === "going";
  const counts: string[] = [];
  if (Number(e.host_count) > 0) counts.push(`${e.host_count} host${Number(e.host_count) === 1 ? "" : "s"}`);
  if (Number(e.attendee_count) > 0) counts.push(`${e.attendee_count} going`);
  const d = eventDate(e.start_at);
  return `<a class="ev${going ? "" : " disc"}" data-tier="${going ? "going" : "browsed"}" href="${PREFIX}/event/${esc(e.id)}" data-start="${d ? d.toISOString() : ""}"${e._coverHref ? ` data-cover="${esc(e._coverHref)}"` : ""}>
    <div class="nm">${esc(e.name)}</div>
    <div class="meta">${eventTime(d)}${isPast && d ? ` · ${esc(relativeTime(d))}` : ""}${e.location ? " · " + esc(e.location) : ""}</div>
    <div class="row">
      ${going ? "" : `<span class="badge browsed" title="synced from a browsed feed (no RSVP)">browsed</span>`}
      ${counts.length ? `<span class="count">${counts.join(" · ")}</span>` : `<span class="count" style="color:var(--ink-faint)">${going ? "no guest list yet" : "not RSVP&rsquo;d"}</span>`}
      ${contributors
        .slice(0, 3)
        .map((c) => `<span class="badge via">via ${esc(c)}</span>`)
        .join("")}
      ${contributors.length > 3 ? `<span class="count">+${contributors.length - 3}</span>` : ""}
    </div>
  </a>`;
}

// ── the dashboard: a built shell and one island ──────────────────────────────
// Since 2026-09-25 build.ts step 5b bakes renderSerendipityPage() once, so the
// shell (12 KB of CSS, the toolbar and its client script) ships as a q11 twin
// with a dcz delta, an ETag and hashed script-src. The pool's half, the count
// line and the cards, is the island at EVENTS_URL, cached at the edge for the
// 60 s the whole dashboard used to take and evicted by every mutation below.
// A view carrying a flash ?msg= still renders live, since that one belongs to
// the person who just acted.
export const EVENTS_URL = `${PREFIX}/events.html`;

const DASHBOARD_LEDE = `<h1 class="page">Events</h1>
      <p class="lede">A public, collective database of events worth going to and who&apos;s showing up, fed by anyone who contributes their Luma feed. Click any event to see who&apos;s going.</p>`;

// The toolbar hides itself over an empty pool, on the built page (where the
// island may say the pool is empty) as on the live one.
const DASHBOARD_TOOLBAR = `<div class="toolbar">
        <input class="xp-field search" id="ev-search" type="search" aria-label="Search events" placeholder="Search events, places, contributors…" autocomplete="off">
        <div class="chips" id="ev-chips">
          <button type="button" class="chip on" data-when="all" aria-pressed="true">All</button>
          <button type="button" class="chip" data-when="week" aria-pressed="false">This week</button>
          <button type="button" class="chip" data-when="weekend" aria-pressed="false">This weekend</button>
        </div>
      </div>`;

const DASHBOARD_TAIL = `<p class="empty-filter" id="ev-none">No events match. Clear the search or pick a wider range.</p>
      <div id="ev-tip" popover="manual" aria-hidden="true"></div>
      ${EVENT_SCRIPT}`;

// The placeholder model: a count line and a screenful of unread cards. The
// number of cards is not the live number, and it does not need to be: nothing
// follows the island but the hidden no-match note and the popover.
const PENDING_CARDS = 8;

/** The island: the pool's count line and its cards, or the empty panel. */
async function renderDashboardEvents(d, env) {
  // The sync line rides the island rather than the baked shell, so a new
  // reading costs no page re-mint, and a failed read of it costs the line
  // alone rather than the whole list.
  const [events, contribCount, health] = await Promise.all([dashboardSchedule(d), countContributors(d), readSyncHealth(d).catch(() => null)]);
  const sync = health ? syncHealthLine(health) : "";
  if (!events.length) {
    return `<div class="empty">
        <p style="font-size:14px;margin:0 0 6px"><b>The pool is empty.</b></p>
        <p class="note">No one has contributed events yet. <a href="${PREFIX}/contribute">Contribute your Luma feed</a> to seed it.</p>
        ${sync ? `<p class="note">${sync}</p>` : ""}
      </div>`;
  }
  const now = Date.now();
  const PAST_CAP = 30; // past-event cards were ~88% of the payload, mostly unscrolled
  // Stay in schedule order within each RSVP tier. Invalid dates belong
  // to neither section, while undated events are upcoming.
  type ScheduledEvent = { id: string; start_at: string | null; user_status: string | null; _coverHref?: string };
  const upcoming: ScheduledEvent[] = [];
  const pastAll: (ScheduledEvent & { start: number })[] = [];
  for (const event of events) {
    const start = event.start_at ? Date.parse(event.start_at) : Infinity;
    if (start >= now) upcoming.push(event);
    else if (start < now) pastAll.push({ ...event, start });
  }
  const goingFirst = (a, b) => Number(b.user_status === "going") - Number(a.user_status === "going");
  upcoming.sort(goingFirst);
  pastAll.sort((a, b) => goingFirst(a, b) || b.start - a.start);
  const past = pastAll.slice(0, PAST_CAP);
  const shown = [...upcoming, ...past];
  const cards = await dashboardCards(d, shown);
  await Promise.all(
    shown.map(async (e) => {
      const details = cards.get(e.id);
      if (details?.cover_url) e._coverHref = await coverProxyUrl(details.cover_url, env);
    }),
  );
  // A concurrent sync may have removed an event since the schedule read.
  const card = (e, isPast) => (cards.has(e.id) ? eventCard({ ...e, ...cards.get(e.id) }, isPast) : "");
  return `<p class="lede">${events.length} event${events.length === 1 ? "" : "s"} in the pool, fed by ${contribCount} contributor${contribCount === 1 ? "" : "s"}.${sync ? `<br>${sync}` : ""}</p>
      ${upcoming.length ? `<div class="grp" data-grp>Upcoming (${upcoming.length})</div>${upcoming.map((e) => card(e, false)).join("")}` : ""}
      ${pastAll.length ? `<div class="grp" data-grp>Past ${pastAll.length > PAST_CAP ? `(${PAST_CAP} of ${pastAll.length})` : `(${pastAll.length})`}</div>${past.map((e) => card(e, true)).join("")}` : ""}`;
}

function pendingDashboardEvents() {
  return `<p class="lede">… events in the pool, fed by … contributors.</p>
      <div class="grp">Upcoming (…)</div>${Array.from({ length: PENDING_CARDS }, () => eventCard({ pending: true }, false)).join("")}`;
}

// The live dashboard, for a view carrying a flash message (and for local dev,
// where no bake is staged).
async function renderDashboard(d, path, msg, env) {
  const events = await renderDashboardEvents(d, env);
  const toolbar = events.startsWith(`<div class="empty">`) ? "" : DASHBOARD_TOOLBAR;
  return html(200, shell("Events", path, banner(msg) + DASHBOARD_LEDE + toolbar + events + DASHBOARD_TAIL));
}

/** The shell build.ts bakes. It takes no arguments, so every build agrees. */
export function renderSerendipityPage() {
  const { head, mount } = island({
    id: "sd-events",
    url: EVENTS_URL,
    placeholder: unsafeHtml(pendingDashboardEvents()),
    fallback: { says: "The events arrive", shows: "them" },
  });
  const fail = `<p class="sd-fail">The events didn't load. <a href="${EVENTS_URL}">${EVENTS_URL}</a> has it as plain HTML.</p>`;
  return html(200, shell("Events", PREFIX, DASHBOARD_LEDE + DASHBOARD_TOOLBAR + mount.html + fail + DASHBOARD_TAIL + islandScript().html, head.html));
}

// The island's response. Cookie-free and shared, so it may sit in the edge cache.
async function handleDashboardEvents(env, d, ctx, cacheKey) {
  let hit = await caches.default.match(cacheKey);
  if (!hit) {
    hit = islandResponse(unsafeHtml(await renderDashboardEvents(d, env)), { "cache-control": "public, max-age=60, s-maxage=60" });
    ctx.waitUntil(caches.default.put(cacheKey, hit.clone()));
  }
  return hit;
}

export function attendeeRow(a) {
  const sub = [a.role, a.company].filter(Boolean).join(" · ") || a.bio_short || (a.location ? `📍 ${a.location}` : "");
  const soc: string[] = [];
  if (a.twitter_handle) soc.push(`<a href="https://x.com/${esc(a.twitter_handle.replace(/^@/, ""))}" rel="noopener external">𝕏</a>`);
  const linkedin = httpUrl(a.linkedin_url);
  if (linkedin) soc.push(`<a href="${esc(linkedin)}" rel="noopener external">in</a>`);
  else if (a.linkedin_handle) soc.push(`<a href="https://linkedin.com/in/${esc(a.linkedin_handle)}" rel="noopener external">in</a>`);
  const website = httpUrl(a.website);
  if (website) soc.push(`<a href="${esc(website)}" rel="noopener external">web</a>`);
  // No whitespace between the tags: Chrome gives a skipped row one blank text per gap in
  // the accessibility tree, 5,706 on the largest live event (2026-12-26).
  return `<div class="att">${avatar(a.name)}<div class="who"><div class="n">${esc(a.name)}${a.times_seen > 1 ? ` <span class="count" title="seen at ${a.times_seen} events">×${a.times_seen}</span>` : ""}</div>${sub ? `<div class="sub">${esc(sub)}</div>` : ""}</div>${soc.length ? `<div class="soc">${soc.join("")}</div>` : ""}</div>`;
}

async function renderEvent(d, id, path) {
  // all three reads in parallel — one fewer serial D1 round-trip per view. the
  // attendee/contributor reads run even on a 404 (rare), worth it for the common case.
  const [ev, rows, contributors] = await Promise.all([queryEvent(d, id), queryEventAttendees(d, id), queryContributors(d, id)]);
  if (!ev) {
    return html(
      404,
      shell(
        "Not found",
        path,
        `<h1 class="page">Event not found</h1><p class="lede">No event with that id is in the pool.</p><p><a class="xp-button" href="${PREFIX}">&larr; All events</a></p>`,
      ),
    );
  }
  const hosts = rows.filter((a) => a.is_host);
  const guests = rows
    .filter((a) => !a.is_host)
    .map((a) => ({ ...a, _s: attendeeScore(a) }))
    .sort((a, b) => b._s - a._s || a.name.localeCompare(b.name));
  const d0 = eventDate(ev.start_at);
  const lumaUrl = ev.url || (ev.id ? `https://lu.ma/${esc(ev.id)}` : null);
  const body = `
    <p style="margin:0 0 10px"><a href="${PREFIX}">&larr; All events</a></p>
    <h1 class="page">${esc(ev.name)}</h1>
    <p class="lede">${eventTime(d0)}${ev.location ? " · " + esc(ev.location) : ""}${lumaUrl ? ` · <a href="${esc(lumaUrl)}" rel="noopener external">View on Luma -&gt;</a>` : ""}</p>
    ${contributors.length ? `<div class="row" style="display:flex;gap:6px;flex-wrap:wrap;margin:-8px 0 14px"><span class="grp" style="margin:0">Contributed by</span>${contributors.map((c) => `<span class="badge via"${Number(c.enabled) === 0 ? ' style="text-decoration:line-through;opacity:.6"' : ""}>${esc(c.label)}</span>`).join("")}</div>` : ""}
    ${ev.description && ev.description.trim() ? `<button class="xp-button" type="button" style="margin:0 0 12px" onclick="var d=this.nextElementSibling;d.hidden=false;this.remove()">Show description &#9662;</button><div class="evdesc" hidden="until-found">${esc(ev.description.trim())}</div>` : ""}
    ${hosts.length ? `<div class="grp">${hosts.length === 1 ? "Host" : "Hosts"}</div><div class="alist">${hosts.map(attendeeRow).join("")}</div>` : ""}
    <div class="grp">Attendees${guests.length ? ` (${guests.length})` : ""}</div>
    ${
      guests.length
        ? `<div class="alist">${guests.map(attendeeRow).join("")}</div>`
        : `<div class="empty"><p class="note">No guest list loaded for this event yet.</p></div>`
    }`;
  return html(200, shell(ev.name, path, body + EVENT_SCRIPT, "", eventDescription(ev, d0, guests.length)));
}

// exported for contract-form-fields-have-names.test.ts
export async function renderContribute(d, path, uid, msg) {
  // One summary row owns all three numbers this page needs. These used to be
  // three D1 calls (two overlapped, then the connected browser's event count),
  // so the common connected path still paid two binding-latency windows. The
  // seed row keeps the aggregate present when this browser is not a contributor.
  const summary = await d
    .prepare(
      `
    WITH own AS (SELECT user_key, label, enabled FROM user_cookies WHERE user_key = ?)
    SELECT (SELECT COUNT(*) FROM user_cookies WHERE enabled = 1) AS active_count,
           own.user_key, own.label, own.enabled,
           (SELECT COUNT(*) FROM event_contributions ec WHERE ec.user_key = own.user_key) AS event_count
      FROM (SELECT 1) seed LEFT JOIN own ON 1 = 1`,
    )
    .get(uid);
  const n = Number(summary?.active_count || 0);
  const own = summary?.user_key ? summary : null;
  const cnt = own ? Number(own.event_count) : 0;
  const body = `<h1 class="page">Contribute</h1>
    <p class="lede">Serendipity pools events worth going to &mdash; and who&apos;s going &mdash; into one public view. Add an event by link, or connect your Luma feed to sync everything. ${n} active contributor${n === 1 ? "" : "s"} so far.</p>
    ${banner(msg)}
    ${own ? `<div class="connected">&#10003; You&apos;re contributing as <b>${esc(own.label || "unnamed")}</b> &mdash; ${cnt} event${cnt === 1 ? "" : "s"} from your feed are in the pool. Re-paste below to refresh your Luma session.</div>` : ""}

    <div class="grp">Add events by link</div>
    <p class="note" style="margin:0 0 8px">Paste public Luma links (<code>lu.ma/&hellip;</code> or <code>luma.com/&hellip;</code>) &mdash; one per line. No login needed. A single <b>event</b> comes in whole; a <b>calendar</b> (e.g. <code>luma.com/newinterfaces</code>) or a <b>discovery page</b> (<code>luma.com/crypto</code>, <code>/ai</code>, <code>/nyc</code>) expands into its events, up to ${LIST_CAP} per link. Added events show as &ldquo;browsed&rdquo; until someone going syncs their feed and fills the guest list.</p>
    <form method="POST" action="${PREFIX}/add-event">
      <textarea class="xp-field" name="links" rows="3" aria-label="Luma links, one per line" placeholder="https://lu.ma/your-event&#10;https://luma.com/crypto&#10;https://luma.com/newinterfaces" autocomplete="off" spellcheck="false"></textarea>
      <button class="xp-button" type="submit">Add to the pool</button>
    </form>

    <div class="grp">Sync your whole Luma feed</div>
    <p class="note" style="margin:0 0 8px">Connect once to keep <em>all</em> your events in sync &mdash; including the guest lists a single link can&apos;t see.</p>
    <ol class="steps note">
      <li>Install the <a href="https://cookie-editor.com/" rel="noopener external">Cookie-Editor</a> extension.</li>
      <li>Open <a href="https://lu.ma" rel="noopener external">lu.ma</a> and sign in.</li>
      <li>Click the Cookie-Editor icon &rarr; <code>Export</code> &rarr; <code>Export as JSON</code>.</li>
      <li>Paste it below and save &mdash; your events sync into the pool immediately.</li>
    </ol>
    <form method="POST" action="${PREFIX}/cookies">
      <input class="xp-field" name="label" maxlength="40" aria-label="Label for your feed" placeholder="Label (e.g. 'aadharsh/personal')" value="${esc(own?.label || "")}" autocomplete="off">
      <textarea class="xp-field" name="cookies" rows="5" aria-label="Luma cookies, as exported JSON" placeholder='[{"name":"luma.auth-session-key","value":"usr-XXX.YYY"}, ...]' autocomplete="off" spellcheck="false"></textarea>
      <p class="note" style="margin:0 0 8px">Stored privately, used only to sync your Luma events into the shared pool. Must contain <code>luma.auth-session-key</code>.</p>
      <button class="xp-button primary" type="submit">${own ? "Refresh my events" : "Save &amp; sync"}</button>
    </form>`;
  return html(
    200,
    shell(
      "Contribute",
      path,
      body,
      "",
      "Add an event to Serendipity by link, or connect a Luma feed to sync every event you're going to into the shared pool.",
    ),
  );
}

// parse a Cookie-Editor JSON export (or a "name=value; ..." header) into our
// stored shape. Throws with a human message if no luma.auth-session-key.
// Exported for the contract suite (contract-the-luma-session-jar.test.ts).
export function parseCookies(raw) {
  const t = (raw || "").trim();
  let cookies;
  if (t.startsWith("[")) {
    const arr = JSON.parse(t);
    cookies = arr.map((c) => ({
      name: c.name,
      value: c.value,
      domain: c.domain ?? ".lu.ma",
      path: c.path ?? "/",
      expires: c.expirationDate ?? -1,
      httpOnly: c.httpOnly ?? false,
      secure: c.secure ?? true,
      sameSite: c.sameSite === "lax" ? "Lax" : c.sameSite === "strict" ? "Strict" : c.sameSite === "none" ? "None" : "Lax",
    }));
  } else {
    const pairs = t
      .split(";")
      .map((s) => s.trim())
      .filter(Boolean);
    if (!pairs.length) throw new Error("No cookies found in input");
    cookies = pairs.map((p) => {
      const eq = p.indexOf("=");
      return {
        name: eq === -1 ? p : p.slice(0, eq),
        value: eq === -1 ? "" : p.slice(eq + 1),
        domain: ".lu.ma",
        path: "/",
        expires: -1,
        httpOnly: false,
        secure: true,
        sameSite: "Lax",
      };
    });
  }
  // Keep only Luma's own cookies, for the reason cookieJar() gives; it applies
  // the same filter on load.
  cookies = cookies.filter((c) => c.name.startsWith("luma."));
  const auth = cookies.find((c) => c.name === "luma.auth-session-key");
  if (!auth) throw new Error("Missing luma.auth-session-key: sign in to lu.ma, then export your cookies again");
  const dot = auth.value.indexOf(".");
  const u = dot === -1 ? auth.value : auth.value.slice(0, dot);
  return { cookiesJson: JSON.stringify({ cookies, capturedAt: new Date().toISOString() }), lumaUserId: u.startsWith("usr-") ? u : null };
}

function contributionRedirect(msg: string, toDashboard = false) {
  const path = toDashboard ? PREFIX : `${PREFIX}/contribute`;
  return new Response(null, { status: 303, headers: { location: `${path}?msg=${encodeURIComponent(msg)}` } });
}

async function handleContribution(request, d, uid, submit: (form: FormData, d: ReturnType<typeof db>, uid: string) => Promise<Response>) {
  const capped = await cappedRequestBody(request);
  if (!capped) return contributionRedirect("That form was too large");
  const form = await capped.formData().catch(() => null);
  if (!form) return contributionRedirect("Couldn't read the form");
  return submit(form, d, uid);
}

// POST /serendipity/cookies — public contribute: save this uid's cookies + sync.
async function handleCookies(form: FormData, d, uid) {
  const label = asText(form.get("label"), "").trim().slice(0, 40) || null;
  let parsed;
  try {
    parsed = parseCookies(asText(form.get("cookies"), ""));
  } catch (e) {
    return contributionRedirect(e instanceof Error ? e.message : "Invalid cookies");
  }
  await d
    .prepare(
      `INSERT INTO user_cookies (user_key,cookies_json,luma_user_id,label,enabled,updated_at)
    VALUES (?,?,?,?,1,datetime('now'))
    ON CONFLICT(user_key) DO UPDATE SET cookies_json=excluded.cookies_json,luma_user_id=excluded.luma_user_id,label=COALESCE(?,user_cookies.label),updated_at=datetime('now')`,
    )
    .run(uid, parsed.cookiesJson, parsed.lumaUserId, label, label);
  const r = await syncEvents(d, uid, parsed.cookiesJson);
  if (r.error) return contributionRedirect("Saved, but the Luma sync failed: " + r.error);
  return contributionRedirect(`Synced ${r.synced} events. Thanks for contributing!`, true);
}

// /serendipity/mcp-info is BAKED at deploy since 2026-09-25 (build.ts step 5b):
// a fixed tool list and the endpoint URL, with nothing read per request, so it
// ships as a q11 twin with a dcz delta and an ETag like any built page. The live
// arm below stays for local dev, where no bake is staged.
export const MCP_INFO_PATH = `${PREFIX}/mcp-info`;

/** The page build.ts bakes. It takes no arguments, so every build agrees. */
export function renderMcpInfoPage() {
  return renderMcpInfo(MCP_INFO_PATH);
}

function renderMcpInfo(path) {
  const ep = `https://aadhar.sh${PREFIX}/mcp`;
  const tool = (n, args, desc) =>
    `<div class="att"><div class="who"><div class="n"><code>${n}</code>${args ? ` <span class="sub" style="display:inline">(${args})</span>` : ""}</div><div class="sub">${desc}</div></div></div>`;
  const body = `<h1 class="page">For agents</h1>
    <p class="lede">Serendipity is built to be queried by agents, not just people. A read-only MCP (Model Context Protocol) endpoint is live at <code>${ep}</code>. Point any MCP client at it (Streamable-HTTP transport, JSON-RPC over POST) and ask "what events are good, and who's going." Public data only: no auth, no writes, and never private contact details.</p>
    <div class="grp">Tools</div>
    <div class="alist">
      ${tool("list_events", "when, rsvp, q, limit", "Events in the pool with a head count + an RSVP tier. By default returns only events a contributor actually RSVP&apos;d to / hosts (the ones with rosters), plus a count of browsed-but-not-RSVP&apos;d events hidden; rsvp:&quot;all&quot; includes those (first-class first), rsvp:&quot;discovered&quot; returns only them.")}
      ${tool("get_event", "id", "One event in full: description, hosts, the guest list (who&apos;s going), contributors.")}
      ${tool("search_people", "q, limit", "Find people by name; returns role/company/socials and their events split into going_to and been_to.")}
      ${tool("lookup_handles", "handles", "Match up to 50 X handles to the people who list them on Luma, with the same events split; unmatched handles come back null.")}
      ${tool("list_contributors", "", "The people feeding the pool: a label, an id prefix, and how many events each fed in.")}
      ${tool("contributor_events", "contributor", "One contributor&apos;s whole footprint (by cookie id, id prefix, or label), split into going_to and been_to.")}
      ${tool("frequent_people", "when, limit", "Who shows up across the most events (who you&apos;re seeing a lot), with an event count.")}
      ${tool("co_attendees", "q, limit", "Who one person crosses paths with most, with the shared event names. Pass your own name for &quot;who am I seeing a lot&quot;.")}
      ${tool("connections", "min_shared, limit", "The tightest co-attendance pairs pool-wide (who&apos;s seeing who), with shared counts + event names.")}
      ${tool("shared_events", "a, b", "The events two named people both attended (did they cross paths, and where).")}
      ${tool("stats", "", "Pool overview: event counts, distinct people, active contributors.")}
    </div>
    <div class="grp">Connect</div>
    <p class="note" style="margin:0 0 8px">Add it to an MCP client config:</p>
    <pre class="code-block" style="font-family:var(--font-mono);font-size:12px;white-space:pre-wrap;background:oklch(97% 0 0);border:1px solid var(--slate-82);border-radius:3px;padding:10px;overflow:auto;margin:0 0 12px">{
  "mcpServers": {
    "serendipity": { "url": "${ep}" }
  }
}</pre>
    <p class="note">It exposes exactly what the dashboard shows: event details and who&apos;s going, with names, roles, companies, and public social links. The email and phone columns behind the pool never leave the database.</p>`;
  return html(
    200,
    shell(
      "For agents",
      path,
      body,
      "",
      "Query Serendipity's event pool from an agent: a read-only MCP endpoint over Streamable HTTP, with tools to find events and see who's going.",
    ),
  );
}

// POST /serendipity/add-event — public: add events to the pool by Luma link.
async function handleAddEvent(form: FormData, d, uid) {
  const raw = asText(form.get("links"), "");
  if (!raw.trim()) return contributionRedirect("Paste at least one Luma event, calendar, or discovery-page link");
  let r;
  try {
    r = await addEventsByLink(d, uid, raw);
  } catch (e) {
    return contributionRedirect("Add failed: " + (e instanceof Error ? e.message : String(e)));
  }
  if (!r.added) return contributionRedirect("Couldn't resolve those. Make sure they're public Luma event, calendar, or discovery-page links");
  let msg = `Added ${r.added} event${r.added === 1 ? "" : "s"} to the pool`;
  const bits = [...r.names.slice(0, 2), ...r.sources.slice(0, 2)];
  if (bits.length) msg += `: ${bits.join(", ")}${r.names.length + r.sources.length > bits.length ? " …" : ""}`;
  if (r.failed.length) msg += ` · ${r.failed.length} couldn't be resolved`;
  return contributionRedirect(msg, true);
}

// ── cover-proxy request signing ─────────────────────────────────────────────
// The /cover proxy fetches a caller-supplied URL and edge-caches it (s-maxage 7d).
// Left open that's an SSRF-shaped vector: any third party could point ?u= at an
// arbitrary host that returns image/* (incl. internal/metadata endpoints) and have
// aadhar.sh fetch + cache it. We deliberately do NOT allowlist hosts — covers come
// from arbitrary CDNs (lumacdn, unsplash, organizer-chosen), and allowlisting was
// whack-a-mole that silently broke external covers. Instead the worker HMAC-signs
// every cover URL it emits and only honours requests carrying a valid signature for
// their exact ?u= value. Any external CDN still works; an attacker can't forge the
// MAC, so attacker-chosen URLs are rejected. Secret reuses SYNC_SECRET (override
// with a dedicated COVER_SECRET). If neither is set the proxy degrades to open —
// that's an unconfigured deploy only, not anything an attacker can induce.
function coverSecret(env) {
  return (env && (env.COVER_SECRET || env.SYNC_SECRET)) || null;
}
// Same-origin, signed cover-proxy URL for a raw cover_url ("" when there's none).
async function coverProxyUrl(rawUrl, env) {
  if (!rawUrl) return "";
  const base = `${PREFIX}/cover?u=${encodeURIComponent(rawUrl)}`;
  const secret = coverSecret(env);
  return secret ? `${base}&s=${await sign(rawUrl, secret)}` : base;
}

// ── router ────────────────────────────────────────────────────────────────────
// GET /serendipity/cover?u=<encoded image url>[&s=<hmac>] — same-origin cover proxy.
// Resizes via Cloudflare Image Transformations (cf.image) so the hover tooltip
// pulls a ~520px thumbnail instead of the multi-MB original (covers ran up to
// 6.4 MB). Two wins: covers become same-origin (any organizer-chosen host loads
// without widening CSP), and the bytes shrink. If Transformations aren't enabled
// on the zone, cf.image is silently ignored and the original is streamed through
// — still same-origin, just full-size, so nothing breaks before the toggle flips.
// The &s= signature (see above) gates which URLs are honoured — verified before the
// cache lookup so a forged/unsigned URL can neither be served from nor written to
// the shared edge cache.
async function handleCover(request, env, ctx) {
  const url = new URL(request.url);
  const raw = url.searchParams.get("u");
  if (!raw) return new Response("missing u", { status: 400 });
  let target;
  try {
    target = new URL(raw);
  } catch {
    return new Response("bad u", { status: 400 });
  }
  if (target.protocol !== "https:") return new Response("https only", { status: 400 });
  if (target.port && target.port !== "443") return new Response("https only", { status: 400 });
  // SSRF guard, before any fetch and independent of the signature below.
  // the cover fetch degrades to an unsigned plain fetch when Transformations are
  // off, so a signature check alone is not the gate; the host floor runs regardless.
  if (privateHostBlocked(target.hostname.toLowerCase())) return new Response("blocked host", { status: 400 });
  const secret = coverSecret(env);
  if (secret && !(await verify(raw, url.searchParams.get("s"), secret))) {
    return new Response("bad or missing signature", { status: 403 });
  }

  const hit = await caches.default.match(request);
  if (hit) return hit;

  // EVERY hop meets the rules the first one did. Until 2026-10-01 this checked
  // the host floor on the URL it was handed and then let fetch() follow
  // redirects by default, so a public host that 302'd to a private address was
  // followed: the one outbound door on the site that bypassed the per-hop walk
  // lib/public-fetch.ts exists for. A refused hop answers like a refused first
  // hop, 400, and the request to it is never made.
  const coverHop = (raw) => {
    let hop;
    try {
      hop = new URL(raw);
    } catch {
      return { ok: false, error: "bad redirect" };
    }
    if (hop.protocol !== "https:" || (hop.port && hop.port !== "443")) return { ok: false, error: "https only" };
    if (privateHostBlocked(hop.hostname.toLowerCase())) return { ok: false, error: "blocked host" };
    return { ok: true };
  };
  const ua = { "user-agent": BOT_UA };
  const fetchCover = (init) => fetchFollowingPublicRedirects(target.toString(), () => init, coverHop);
  let walked;
  try {
    walked = await fetchCover({
      headers: ua,
      // format:'webp' (not 'auto') so every client gets one format — keeps the
      // shared edge cache key correct without a Vary:Accept dance. webp is
      // supported everywhere the site targets (Safari 16+, all evergreen).
      cf: { image: { width: 520, quality: 72, fit: "scale-down", format: "webp" } },
    });
    if (walked.ok && !walked.response.ok) throw new Error("upstream " + walked.response.status);
  } catch {
    // Transformations off / transform error → plain fetch, original bytes.
    try {
      walked = await fetchCover({ headers: ua });
    } catch {
      return new Response("upstream fetch failed", { status: 502 });
    }
  }
  if (!walked.ok) return new Response(walked.error, { status: 400 });
  const upstream = walked.response;
  const ct = upstream.headers.get("content-type") || "";
  if (!upstream.ok || !ct.startsWith("image/")) return new Response("not an image", { status: 415 });

  const h = new Headers();
  h.set("content-type", ct);
  h.set("cache-control", "public, max-age=86400, s-maxage=604800");
  h.set("x-content-type-options", "nosniff");
  const out = new Response(upstream.body, { status: 200, headers: h });
  ctx.waitUntil(caches.default.put(request, out.clone()));
  return out;
}

// ════════════════════════════════════════════════════════════════════════════
// MCP — read-only Model Context Protocol surface at /serendipity/mcp.
// Streamable-HTTP transport (JSON-RPC 2.0 over POST), stateless + dependency-
// free — the same hand-rolled style as the rest of this Worker. It reuses the
// query layer above and exposes ONLY the public read surface the dashboard
// renders. The email / phone_numbers / raw_json columns on attendees+enrichments
// never cross this boundary. No auth, no writes — the same data, for agents.
// ════════════════════════════════════════════════════════════════════════════

// DUAL-ERA as of 2026-07-28, on the same terms as the site server at /mcp: a
// request carrying modern `_meta` is served statelessly under the new revision,
// an `initialize` request selects legacy semantics. The wire rules live in
// src/worker/lib/mcp-protocol.ts and are SHARED with /mcp, deliberately
// — two MCP servers on one origin speaking different dialects is a bug waiting
// to be reported by a client author rather than by us.
export const SERENDIPITY_MCP_SERVER_INFO = { name: "serendipity", title: "Serendipity", version: "2.0.0" };
export const SERENDIPITY_MCP_CAPABILITIES = { tools: {} };
export const SERENDIPITY_MCP_INSTRUCTIONS =
  "Read-only access to the Serendipity event pool: community-curated events and who's going. Start with stats or list_events, drill in with get_event, find people with search_people, or match X handles with lookup_handles. Public data only.";

const MCP = mcpServer({
  serverInfo: SERENDIPITY_MCP_SERVER_INFO,
  capabilities: SERENDIPITY_MCP_CAPABILITIES,
  instructions: SERENDIPITY_MCP_INSTRUCTIONS,
});

// exported for the contract suite: the protocol-level methods (server/discover,
// initialize, the list surfaces, the version + header gate) touch no database,
// so they are drivable with a null `d`. Same reason shouldUseWorkersCache was
// pulled into lib/cache.ts: a dispatcher-private function is a function no
// test can reach, and the bug that taught us that shipped through a green CI.
export async function handleMcp(request, _env, d) {
  const cors = mcpCorsHeaders();
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
  const respond = (obj, status = 200) =>
    new Response(obj === null ? null : JSON.stringify(obj), {
      status,
      headers: { ...cors, "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
    });
  if (request.method !== "POST") {
    // stateless server: no server-initiated SSE stream, POST JSON-RPC only.
    return respond({ error: "Use POST with JSON-RPC 2.0. Docs: " + PREFIX + "/mcp-info" }, 405);
  }
  const capped = await cappedRequestBody(request);
  if (!capped) return respond(mcpError(null, -32600, "Request body too large"), 413);
  let payload;
  try {
    payload = await capped.json();
  } catch {
    return respond(mcpError(null, -32700, "Parse error"));
  }

  const dispatch = async (msg) => {
    const id = msg.id,
      m = msg.method;
    try {
      // MUST be implemented as of 2026-07-28.
      if (m === "server/discover") return MCP.discover(id);
      // Kept for pre-2026 clients, which have no fall-forward mechanism.
      if (m === "initialize") return MCP.initialize(id, msg.params && msg.params.protocolVersion);
      if (m === "ping") return { jsonrpc: "2.0", id, result: {} };
      // MCP_TOOLS is a literal array nothing sorts or filters, so tools/list is
      // deterministic, which 2026-07-28 asks for so clients can cache it.
      if (m === "tools/list") return MCP.result(id, { tools: MCP_TOOLS }, CACHE_STATIC);
      // This server exposes no resources (capabilities says so). The empty
      // lists are answered anyway rather than 404'd, because a client that asks
      // deserves "none" instead of an error it has to special-case.
      if (m === "resources/list") return MCP.result(id, { resources: [] }, CACHE_EMPTY);
      if (m === "resources/templates/list") return MCP.result(id, { resourceTemplates: [] }, CACHE_EMPTY);
      if (m === "prompts/list") return MCP.result(id, { prompts: [] }, CACHE_EMPTY);
      if (m === "tools/call") {
        const name = msg.params && msg.params.name;
        // Every tool on this server reads today, so this refuses nothing yet.
        // It is here so that the day one of them writes, the preview guard is
        // already in place rather than remembered. The site server learned that
        // lesson the expensive way (lib/preview.ts).
        const refusedOnPreview = previewToolRefusal(request, MCP_TOOLS, name);
        if (refusedOnPreview) return MCP.result(id, { content: [{ type: "text", text: refusedOnPreview }], isError: true });
        const out = await mcpCallTool(d, name, (msg.params && msg.params.arguments) || {});
        if (out && out._unknown) return mcpError(id, -32602, "Unknown tool: " + name);
        // A failed tool is a RESULT with isError, never a JSON-RPC error: the
        // call succeeded and the model is meant to read the text.
        if (out && out._error) return MCP.result(id, { content: [{ type: "text", text: out._error }], isError: true });
        return MCP.result(id, { content: [{ type: "text", text: JSON.stringify(out, null, 2) }], structuredContent: out });
      }
      return mcpError(id, -32601, "Method not found: " + m);
    } catch (e) {
      return mcpError(id, -32603, "Internal error: " + (e && e.message ? e.message : String(e)));
    }
  };
  const handleOne = (msg) => mcpRequest(msg, request, dispatch);

  if (Array.isArray(payload)) {
    if (payload.length === 0) return respond(mcpError(null, -32600, "Invalid Request"));
    // This server has no per-call rate limit, so the batch cap is the only
    // bound on how many D1 queries one POST starts.
    const refused = mcpBatchRefusal(payload);
    if (refused) return respond(refused, 413);
    const out = (await Promise.all(payload.map(handleOne))).filter((x) => x !== null);
    return out.length ? respond(out) : respond(null, 202);
  }
  const one = await handleOne(payload);
  // 400 on a malformed modern request, per 2026-07-28; 200 otherwise. Same rule
  // /mcp applies, from the same function.
  return one === null ? respond(null, 202) : respond(one, mcpHttpStatus(payload));
}

// Every write here is a POST, and each one evicts the cached dashboard island.
const WRITES: ReadonlySet<string> = new Set(
  ["sync", "sync-descriptions", "enrich", "tag", "companies", "roles", "cookies", "add-event"].map((name) => `${PREFIX}/${name}`),
);
const PAGES: ReadonlySet<string> = new Set([PREFIX, `${PREFIX}/contribute`, MCP_INFO_PATH, `${PREFIX}/cover`, EVENTS_URL]);

// The methods a path answers. routes.ts leaves them to this module
// (`methods: "handler"`). Null means no list to enforce: /mcp answers in its
// own protocol, and an unknown path is a 404 whatever the method.
function methodsFor(path: string): readonly string[] | null {
  if (WRITES.has(path)) return ["POST"];
  if (PAGES.has(path) || path.startsWith(`${PREFIX}/event/`)) return ["GET"];
  return null;
}

export async function handleSerendipity(request, env, ctx, url = new URL(request.url)) {
  let path = url.pathname.replace(/(?<!\/)\/+$/, "") || PREFIX;

  const allow = methodsFor(path);
  const refused = allow && methodGuard(request, allow);
  if (refused) return refused;

  // stable per-browser uid (keys a contributor's cookie set); mint if absent
  let uid = readUid(request),
    setCookie: string | null = null;
  if (!uid) {
    uid = mintUid();
    setCookie = uidCookie(uid);
  }

  if (!env.SERENDIPITY_DB) {
    return html(
      500,
      shell(
        "Setup",
        path,
        `<h1 class="page">Database not bound</h1><p class="lede">The <code>SERENDIPITY_DB</code> D1 binding isn&apos;t attached to this deployment yet.</p>`,
      ),
    );
  }
  const d = db(env);

  // MCP — stateless JSON-RPC, read-only, no uid cookie. early-return like /cover
  // so the response stays cookie-free (and CORS-clean for cross-origin clients).
  if (path === `${PREFIX}/mcp`) return handleMcp(request, env, d);

  const msg = url.searchParams.get("msg");
  const eventsKey = new Request(`${url.origin}${EVENTS_URL}`); // the dashboard island's shared cache key

  // any mutation (a secret-gated trigger, a cookie paste, a link add)
  // invalidates the cached dashboard island
  if (WRITES.has(path)) {
    ctx.waitUntil(caches.default.delete(eventsKey));
  }

  // secret-gated triggers (admin/cron): sync, description backfill, Exa
  // enrichment, Clef tagging, Clairic companies, Clef roles
  if (request.method === "POST" && path === `${PREFIX}/sync`) return handleSync(request, env, d);
  if (request.method === "POST" && path === `${PREFIX}/sync-descriptions`) return handleSyncDescriptions(request, env, d);
  if (request.method === "POST" && path === `${PREFIX}/enrich`) return handleEnrich(request, env, d);
  if (request.method === "POST" && path === `${PREFIX}/tag`) return handleTag(request, env, d);
  if (request.method === "POST" && path === `${PREFIX}/companies`) return handleBioPass(request, env, d, extractCompanies);
  if (request.method === "POST" && path === `${PREFIX}/roles`) return handleBioPass(request, env, d, classifyRoles);

  // same-origin cover proxy (resizes via cf.image) — early return, no uid cookie
  // so the response stays cacheable at the edge.
  if ((request.method === "GET" || request.method === "HEAD") && path === `${PREFIX}/cover`) return handleCover(request, env, ctx);

  // the dashboard's island, early and cookie-free for the same reason
  if ((request.method === "GET" || request.method === "HEAD") && path === EVENTS_URL) {
    try {
      return await handleDashboardEvents(env, d, ctx, eventsKey);
    } catch (error) {
      // The error reaches the dispatcher's 5xx line (lib/failure-note.ts). On
      // 2026-12-07 it was D1's free-tier daily read cap, visible then only in a
      // d1_all span (site 1947).
      noteFailure(request, "pool_read_threw", error);
      return html(503, `<p class="note">The event pool hit a database error.</p>`);
    }
  }

  let res;
  try {
    if (request.method === "POST" && path === `${PREFIX}/cookies`) res = await handleContribution(request, d, uid, handleCookies);
    else if (request.method === "POST" && path === `${PREFIX}/add-event`) res = await handleContribution(request, d, uid, handleAddEvent);
    // The plain GET or HEAD is a built file served by index.ts (routeSerendipity),
    // so this arm renders a flash-message view or local dev's missing bake.
    else if (path === PREFIX) res = await renderDashboard(d, path, msg, env);
    else if (path === `${PREFIX}/contribute`) res = await renderContribute(d, path, uid, msg);
    else if (path === `${PREFIX}/mcp-info`) res = renderMcpInfo(path);
    else if (path.startsWith(`${PREFIX}/event/`)) res = await renderEvent(d, decodeURIComponent(path.slice(`${PREFIX}/event/`.length)), path);
    else res = html(404, shell("Not found", path, `<h1 class="page">404</h1><p class="lede">No such page. <a href="${PREFIX}">Back to events</a>.</p>`));
  } catch (e) {
    // a bound-but-unmigrated / erroring D1 would otherwise throw a bare, unstyled
    // 500 — degrade to the same shell()-styled error the missing-binding case uses.
    res = html(
      500,
      shell("Error", path, `<h1 class="page">Something broke</h1><p class="lede">The event pool hit a database error. Try again in a moment.</p>`),
    );
  }

  if (setCookie) {
    const h = new Headers(res.headers);
    h.append("set-cookie", setCookie);
    res = new Response(res.body, { status: res.status, headers: h });
  }
  return res;
}

// ── embedded site module ─────────────────────────────────────────────────────
// The root aadhar-sh Worker dispatches /serendipity/* here. These headers stay
// local because this surface permits arbitrary HTTPS cover-image hosts while
// the homepage CSP deliberately remains narrower.
export function serendipityCsp(scriptSrc: string) {
  return `default-src 'self'; style-src 'self' 'unsafe-inline'; script-src ${scriptSrc}; img-src 'self' data: https:; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'; object-src 'none'`;
}

export const SERENDIPITY_SECURITY_HEADERS = {
  "content-security-policy":
    // The one policy, with the loose script-src. The built dashboard gets the
    // same string with its build-time hashes instead (serendipityCsp below).
    // img-src is `https:` (any host) because Luma lets organizers point covers
    // at arbitrary CDNs (lumacdn, unsplash, …); allow-listing hosts was whack-a-
    // mole and silently broke the odd external cover. Covers now route through the
    // same-origin /cover proxy, whose full-size fallback is still same-origin, so
    // 'self' carries them and `https:` stays as a spare net.
    serendipityCsp("'self' 'unsafe-inline'"),
  "x-content-type-options": "nosniff",
  "referrer-policy": "strict-origin-when-cross-origin",
  "x-frame-options": "DENY",
  // parity with the _headers set: this is a first-class page of the site
  // (the shared XP shell runs here too), so deny the same unused browser APIs.
  // tokens must be ones a shipping browser still recognizes, or they're inert
  // and log a console error: `browsing-topics` went the way of `interest-cohort`
  // when Chrome removed the Topics API feature (dropped here 2026-07).
  "permissions-policy":
    "camera=(), microphone=(), geolocation=(), payment=(), usb=(), serial=(), bluetooth=(), midi=(), accelerometer=(), gyroscope=(), magnetometer=(), screen-wake-lock=(), hid=(), idle-detection=()",
};

export function withSerendipitySecurityHeaders(response) {
  if (response.status >= 300 && response.status < 400) return response;
  const contentType = response.headers.get("content-type") || "";
  const headers = new Headers(response.headers);
  for (const [key, value] of Object.entries(SERENDIPITY_SECURITY_HEADERS)) {
    // CSP only matters for HTML documents; JSON endpoints inherit the root
    // Worker defaults when the outer dispatcher applies its common headers.
    if (key === "content-security-policy" && !contentType.startsWith("text/html")) continue;
    if (!headers.has(key)) headers.set(key, value);
  }
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}
