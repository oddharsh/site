// Serendipity serves event pages and MCP tools over env.SERENDIPITY_DB.
// The root site Worker dispatches /serendipity/* here. Scheduled sync and
// secret-gated actions update the pool; HTML and MCP share the query layer.

const PREFIX = "/serendipity";

// The desktop partial the rest of the site ships. serendipity is staged beside
// public/ in .build with the same relative layout as the source tree, so this
// one path resolves in both. The markup is in the document and nav.js only
// wires behavior, as on every other page; letting nav.js build the desktop after
// load gave curl and JS-off visitors no desktop and everyone else a shell pop.
import { DESKTOP_CHROME, DESKTOP_HOLD, DESKTOP_TOP } from "../src/worker/lib/desktop.ts";
import { fetchFollowingPublicRedirects, privateHostBlocked } from "../src/worker/lib/public-fetch.ts";
import { BOT_UA } from "../src/worker/lib/botauth.ts";
import { cappedRequestBody, esc, jsonResponse, secretMatches } from "../src/worker/lib/http.ts";
import { shareMeta } from "../src/worker/lib/chrome.ts";
import { sign, verify } from "../src/worker/lib/sign.ts";
import { twinFor } from "../src/worker/lib/twins.ts";
import { titleBar } from "../src/worker/lib/window.ts";
import { unsafeHtml } from "../src/worker/lib/html.ts";
import { island, islandResponse, islandScript } from "../src/worker/lib/island.ts";
import { SUBREQUEST_CAP_FREE, createBudget, isSubrequestLimit, recordBudget } from "../src/worker/lib/budget.ts";
import type { Budget } from "../src/worker/lib/budget.ts";
import { setAttributes, span } from "../src/worker/lib/trace.ts";
import { noteFailure } from "../src/worker/lib/failure-note.ts";
import type { SpanAttrs } from "../src/worker/lib/span-vocabulary.ts";
import { CACHE_EMPTY, CACHE_STATIC, mcpBatchRefusal, mcpCorsHeaders, mcpError, mcpHttpStatus, mcpRequest, mcpServer } from "../src/worker/lib/mcp-protocol.ts";
import { mcpTool } from "../src/worker/lib/mcp-tools.ts";
import { previewToolRefusal } from "../src/worker/lib/preview.ts";
import { asList, asRecord, asText } from "../src/worker/lib/parse.ts";
import { EVENT_FORMATS, EVENT_TAGS_DDL, EVENT_TOPICS, TAG_MIN_CONFIDENCE, askClef, buildTagRequest, tagInputHash } from "./event-tags.ts";
import { ATTENDEE_COMPANIES_DDL, ATTENDEE_COMPANIES_STAMP_DDL, COMPANY_MAX_P_NULL, COMPANY_MODEL, askClairic, buildCompanyRequest } from "./companies.ts";
import { ATTENDEE_ROLES_DDL, ATTENDEE_ROLES_STAMP_DDL, ROLE_MODEL, askRole, buildRoleRequest } from "./roles.ts";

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
let eventFormats: { day: Intl.DateTimeFormat; clock: Intl.DateTimeFormat } | undefined;
const eventFormat = () =>
  (eventFormats ??= {
    day: new Intl.DateTimeFormat("en-US", { weekday: "short", month: "short", day: "numeric", timeZone: "UTC" }),
    clock: new Intl.DateTimeFormat("en-US", { hour: "numeric", minute: "2-digit", timeZone: "UTC", timeZoneName: "short" }),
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
  const when = d ? d.toLocaleDateString("en-US", { month: "long", day: "numeric", year: "numeric", timeZone: "UTC" }) : "date TBD";
  const name = ev.name.length > 80 ? ev.name.slice(0, 79).trimEnd() + "…" : ev.name;
  const where = ev.location ? ` at ${ev.location}` : "";
  const who = going ? ` ${going} ${going === 1 ? "person is" : "people are"} going.` : "";
  return `${name}, ${when}${where}.${who} From Serendipity, a shared pool of events worth going to.`;
}

const EVENT_SCRIPT = '<script src="/serendipity.js" defer></script>';

// influence/seniority proxy, first match wins. Exported as a table so a
// classifier meant to replace it (the role baseline, `git show e7b9e2fb:tools/serendipity-role-baseline.ts`) is
// measured against exactly the regex the roster sorts by.
//
// The tiers came from the Next app's attendeeScore, which was written for a
// job-title field. A Luma bio is how someone describes themselves, so two rules
// joined on 2026-09-23 for how founders and investors actually write it, each
// counted over all 5,116 bios before it went in:
//   founder   "cofounder" as one word (+66), "building @x" (+21), and a bio that
//             OPENS "Building <Name>" (+59). The capital is the signal there, so
//             that one regex is case-sensitive; "building software" is a hobby.
//   investor  a tier the old table did not have at all, on a pool fed by people
//             at a venture firm: investor/investing/vc/angel, GP and the partner
//             titles, and "Partner @x". Scored as c-level, and placed after it so
//             "CTO & angel investor" still reads as the job.
// "Entrepreneur" was measured and left out: about half of its 39 hits were
// "entrepreneur mentor" or a network OF entrepreneurs, not a founder.
// A tier is a LIST of regexes so one rule can keep its case: a single /i
// regex would let `[A-Z0-9]` match lowercase and read "building software" as
// a founder.
export const ROLE_TIERS: readonly (readonly [tier: string, res: readonly RegExp[], points: number])[] = Object.freeze([
  ["founder", [/\b(founder|cofounder)\b|\bbuilding\s+@\S/i, /^\s*[Bb]uilding\s+[A-Z0-9]/], 100],
  ["c-level", [/\b(ceo|cto|coo|cfo|cpo|cmo|cro|chief)\b/i], 90],
  ["investor", [/\b(investor|investing|vc|angel|gp|general\s+partner|managing\s+partner|venture\s+partner|venture\s+capital)\b|\bpartner\s+(@|at\b)/i], 90],
  ["president", [/\bpresident\b/i], 80],
  ["vp", [/\b(vp|vice\s+president)\b/i], 70],
  ["director", [/\b(director|head)\b/i], 60],
  ["lead", [/\b(manager|lead)\b/i], 40],
  ["senior", [/\b(senior|staff|principal)\b/i], 30],
  ["ic", [/\b(engineer|developer|designer|analyst)\b/i], 20],
  ["junior", [/\b(intern|junior|student)\b/i], 5],
] as const);

/** The tier a role line falls in: `unmatched` for text no tier names, `none`
 *  for no text at all. The two differ by 15 points, since saying anything about
 *  yourself is a weak signal of its own. Tested against the text as written,
 *  since one rule reads its capitals. */
export function roleTier(text: string | null | undefined): { tier: string; points: number } {
  const r = text || "";
  for (const [tier, res, points] of ROLE_TIERS) if (res.some((re) => re.test(r))) return { tier, points };
  return r.trim().length ? { tier: "unmatched", points: 15 } : { tier: "none", points: 0 };
}

// The enriched role when there is one, else the person's own Luma bio. On
// 2026-09-23 the role existed for 15 of 19,733 people and a bio for 5,116, so
// reading the role alone left the tiers dark for nearly everyone; read against a
// 60-bio hand-labelled sample, the tiers were right on 24 of the 25 they matched.
//
// Clef's stored role, where the role pass has read the bio, decides the KIND
// of work: on 2026-10-31 it read it at 96% precision and 92% recall on
// held-out bios, where the tiers managed 83% and 52%. The tiers also rank
// SENIORITY, which Clef does not answer, so for operator and engineer work the
// first title tier in the bio still sets the points (Head of BD 60, CEO 90),
// and the lowest title tier when it names none. Founder, investor and student
// take their tiers' points. Researcher, creator, other and not_stated take
// unmatched's 15, since no tier ever ranked those.
const KIND_TIERS = new Set(["founder", "investor"]);
const TIER_POINTS: Record<string, number> = Object.fromEntries(ROLE_TIERS.map(([tier, , points]) => [tier, points]));
function titlePoints(bio: string): number {
  for (const [tier, res, points] of ROLE_TIERS) if (!KIND_TIERS.has(tier) && res.some((re) => re.test(bio))) return points;
  return TIER_POINTS.ic;
}
export function rolePoints(a): number {
  // An enriched role, or a bio the role pass has not read: the tiers, as before.
  if (a.role || !a.clef_role) return roleTier(a.role || a.bio_short).points;
  switch (a.clef_role) {
    case "founder":
    case "investor":
      return TIER_POINTS[a.clef_role];
    case "student":
      return TIER_POINTS.junior;
    case "operator":
    case "engineer":
      return titlePoints(a.bio_short || "");
    case "researcher":
    case "creator":
    case "other":
    case "not_stated":
      return 15;
    default:
      // A label this build does not know, stored before a ROLE_LABELS change
      // and not yet re-asked: the tiers, as for an unread bio.
      return roleTier(a.bio_short).points;
  }
}

export function attendeeScore(a) {
  let s = rolePoints(a);
  if (a.twitter_handle) s += 15;
  if (a.linkedin_handle || a.linkedin_url) s += 5;
  if (a.website) s += 5;
  if (a.times_seen > 1) s += 20;
  if (a.enriched_at) s += 10;
  return s;
}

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

// ── D1 access shim — keeps call sites as db.prepare(sql).all/get/run(...args) ─
const norm = (a) => a.map((v) => (v === undefined ? null : v));
function db(env) {
  const D = env.SERENDIPITY_DB;
  return {
    raw: D,
    // build a bound statement (for batching) without executing
    stmt: (sql, ...a) => D.prepare(sql).bind(...norm(a)),
    // run an array of bound statements in chunks (each chunk = ONE D1 call; the
    // cron's subrequest budget still reserves room for D1 calls, gotcha 36).
    // Returns every statement's result in order, so a SELECT riding a write
    // batch costs no subrequest of its own (syncEvents counts the pool that way).
    async batch(stmts, size = 50) {
      const results: any[] = [];
      for (let i = 0; i < stmts.length; i += size) {
        const r = await D.batch(stmts.slice(i, i + size));
        if (Array.isArray(r)) results.push(...r);
      }
      return results;
    },
    prepare(sql) {
      const st = D.prepare(sql);
      return {
        get: (...a) => st.bind(...norm(a)).first(),
        all: (...a) =>
          st
            .bind(...norm(a))
            .all()
            .then((r) => r.results || []),
        run: (...a) => st.bind(...norm(a)).run(),
      };
    },
  };
}

// ── query layer: the SINGLE source of truth the pages and MCP both read ─────
// Where a person works: what Exa enrichment found, else what Clairic read out
// of their bio when it was sure enough (serendipity/companies.ts). Every
// people read joins the two the same way, so search_people and get_event can
// never disagree about one person.
const WITH_CLAIRIC = {
  company: `COALESCE(en.company, CASE WHEN ac.p_null <= ${COMPANY_MAX_P_NULL} THEN ac.company END) AS company`,
  join: "LEFT JOIN enrichments en ON en.attendee_id = a.id LEFT JOIN attendee_companies ac ON ac.attendee_id = a.id",
};
const EXA_ONLY = { company: "en.company", join: "LEFT JOIN enrichments en ON en.attendee_id = a.id" };
export type CompanySource = typeof EXA_ONLY;

/** The bio passes create their tables on first use, and nothing migrates this
 *  database, so between a deploy and the first tick after it a table can be
 *  absent. That one error reruns the read without it, which is what the roster
 *  showed before; any other error throws. Nested calls each own one table, so
 *  either can be missing without hiding the other. */
async function withTable<S>(table: string, present: S, absent: S, read: (s: S) => Promise<any>) {
  try {
    return await read(present);
  } catch (err) {
    if (!(err instanceof Error ? err.message : String(err)).includes(`no such table: ${table}`)) throw err;
    return read(absent);
  }
}
export const withCompanies = (read: (c: CompanySource) => Promise<any>) => withTable("attendee_companies", WITH_CLAIRIC, EXA_ONLY, read);

// The kind of work Clef read out of the bio (serendipity/roles.ts), which
// rolePoints ranks by. Only the roster reads ask for it.
const WITH_ROLES = { role: "ar.role AS clef_role", join: "LEFT JOIN attendee_roles ar ON ar.attendee_id = a.id" };
export type RoleSource = typeof WITH_ROLES;
export const withRoles = (read: (r: RoleSource) => Promise<any>) => withTable("attendee_roles", WITH_ROLES, { role: "NULL AS clef_role", join: "" }, read);

async function queryEvents(d) {
  return d
    .prepare(
      `SELECT e.id, e.name, e.start_at, e.location, e.url, e.user_status, e.cover_url,
            (SELECT GROUP_CONCAT(label, char(31)) FROM (
               SELECT DISTINCT COALESCE(uc.label, 'unnamed-' || substr(ec.user_key,1,4)) AS label
                 FROM event_contributions ec
                 LEFT JOIN user_cookies uc ON uc.user_key = ec.user_key
                WHERE ec.event_id = e.id)) AS contributors
       FROM events e
      ORDER BY e.start_at ASC`,
    )
    .all();
}

// Search and sort on event metadata, then count guests only for events the
// caller returns. The event_id index makes that read proportional to those rosters.
async function readEventCounts(d, events) {
  const counts = new Map<string, { attendee_count: number; host_count: number }>();
  if (!events.length) return counts;
  const rows = await d
    .prepare(
      `SELECT event_id,
              SUM(CASE WHEN is_host = 0 THEN 1 ELSE 0 END) AS attendee_count,
              SUM(CASE WHEN is_host = 1 THEN 1 ELSE 0 END) AS host_count
         FROM event_attendees
        WHERE event_id IN (SELECT value FROM json_each(?))
        GROUP BY event_id`,
    )
    .all(JSON.stringify(events.map((e) => e.id)));
  for (const row of rows) counts.set(row.event_id, row);
  return counts;
}

async function queryEvent(d, id) {
  return d.prepare(`SELECT id, name, description, start_at, end_at, location, url, ticket_key, user_status FROM events WHERE id = ?`).get(id);
}
async function queryEventAttendees(d, id) {
  return withRoles((r) =>
    withCompanies((c) =>
      d
        .prepare(
          `SELECT a.id AS attendee_id, a.name, a.bio_short,
            (SELECT COUNT(*) FROM event_attendees seen WHERE seen.attendee_id = a.id) AS times_seen,
            ea.is_host,
            a.website, a.twitter_handle, a.linkedin_handle, a.instagram_handle,
            ${c.company}, en.role, ${r.role}, en.bio AS enriched_bio, en.location,
            en.linkedin_url, en.enriched_at
       FROM event_attendees ea
       JOIN attendees a ON a.id = ea.attendee_id
       ${c.join} ${r.join}
      WHERE ea.event_id = ?`,
        )
        .all(id),
    ),
  );
}
async function queryContributors(d, id) {
  return d
    .prepare(
      `SELECT label, MAX(enabled) AS enabled FROM (
       SELECT COALESCE(uc.label, 'unnamed-' || substr(ec.user_key,1,4)) AS label,
              COALESCE(uc.enabled, 0) AS enabled, ec.contributed_at
         FROM event_contributions ec
         LEFT JOIN user_cookies uc ON uc.user_key = ec.user_key
        WHERE ec.event_id = ?)
      GROUP BY label
      ORDER BY MAX(contributed_at) DESC`,
    )
    .all(id);
}
async function countContributors(d) {
  const r = await d.prepare(`SELECT COUNT(*) AS n FROM user_cookies WHERE enabled = 1`).get();
  return r ? Number(r.n) : 0;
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
  <script src="/nav.js" defer></script>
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
  if (Number(e.host_count) > 0) counts.push(`${e.host_count} host${e.host_count == 1 ? "" : "s"}`);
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
  const [events, contribCount, health] = await Promise.all([queryEvents(d), countContributors(d), readSyncHealth(d).catch(() => null)]);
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
  // stable: surface RSVP'd ('going') events first within each section, so the
  // real events lead and a past one isn't buried below the cap by the browsed pile.
  const goingFirst = (arr) => arr.slice().sort((a, b) => Number(b.user_status === "going") - Number(a.user_status === "going"));
  const upcoming = goingFirst(events.filter((e) => !e.start_at || new Date(e.start_at).getTime() >= now));
  const pastAll = events
    .filter((e) => e.start_at && new Date(e.start_at).getTime() < now)
    .sort((a, b) => new Date(b.start_at).getTime() - new Date(a.start_at).getTime());
  const past = goingFirst(pastAll).slice(0, PAST_CAP);
  const shown = [...upcoming, ...past];
  const counts = await readEventCounts(d, shown);
  const card = (e, isPast) => eventCard({ ...e, ...counts.get(e.id) }, isPast);
  // sign the cover-proxy URL for every card we actually render (upcoming + the
  // capped past slice) — not all of pastAll. eventCard reads e._coverHref.
  await Promise.all(
    shown
      .filter((e) => e.cover_url)
      .map(async (e) => {
        e._coverHref = await coverProxyUrl(e.cover_url, env);
      }),
  );
  return `<p class="lede">${events.length} event${events.length == 1 ? "" : "s"} in the pool, fed by ${contribCount} contributor${contribCount == 1 ? "" : "s"}.${sync ? `<br>${sync}` : ""}</p>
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

function attendeeRow(a) {
  const sub = [a.role, a.company].filter(Boolean).join(" · ") || a.bio_short || (a.location ? `📍 ${a.location}` : "");
  const soc: string[] = [];
  if (a.twitter_handle) soc.push(`<a href="https://x.com/${esc(a.twitter_handle.replace(/^@/, ""))}" rel="noopener external">𝕏</a>`);
  if (a.linkedin_url) soc.push(`<a href="${esc(a.linkedin_url)}" rel="noopener external">in</a>`);
  else if (a.linkedin_handle) soc.push(`<a href="https://linkedin.com/in/${esc(a.linkedin_handle)}" rel="noopener external">in</a>`);
  if (a.website) soc.push(`<a href="${esc(a.website)}" rel="noopener external">web</a>`);
  return `<div class="att">${avatar(a.name)}
    <div class="who"><div class="n">${esc(a.name)}${a.times_seen > 1 ? ` <span class="count" title="seen at ${a.times_seen} events">×${a.times_seen}</span>` : ""}</div>
      ${sub ? `<div class="sub">${esc(sub)}</div>` : ""}</div>
    ${soc.length ? `<div class="soc">${soc.join("")}</div>` : ""}</div>`;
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
    <p class="lede">${eventTime(d0)}${ev.location ? " · " + esc(ev.location) : ""}${lumaUrl ? ` · <a href="${esc(lumaUrl)}" rel="noopener external">View on Luma ↗</a>` : ""}</p>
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
    <p class="lede">Serendipity pools events worth going to &mdash; and who&apos;s going &mdash; into one public view. Add an event by link, or connect your Luma feed to sync everything. ${n} active contributor${n == 1 ? "" : "s"} so far.</p>
    ${banner(msg)}
    ${own ? `<div class="connected">&#10003; You&apos;re contributing as <b>${esc(own.label || "unnamed")}</b> &mdash; ${cnt} event${cnt == 1 ? "" : "s"} from your feed are in the pool. Re-paste below to refresh your Luma session.</div>` : ""}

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

// POST /serendipity/cookies — public contribute: save this uid's cookies + sync.
async function handleCookies(request, env, d, uid) {
  const back = (msg, toDash?) =>
    new Response(null, { status: 303, headers: { location: `${PREFIX}${toDash ? "" : "/contribute"}?msg=${encodeURIComponent(msg)}` } });
  const capped = await cappedRequestBody(request);
  if (!capped) return back("That form was too large");
  let form;
  try {
    form = await capped.formData();
  } catch {
    return back("Couldn't read the form");
  }
  const label = (form.get("label") || "").toString().trim().slice(0, 40) || null;
  let parsed;
  try {
    parsed = parseCookies((form.get("cookies") || "").toString());
  } catch (e) {
    return back(e instanceof Error ? e.message : "Invalid cookies");
  }
  await d
    .prepare(
      `INSERT INTO user_cookies (user_key,cookies_json,luma_user_id,label,enabled,updated_at)
    VALUES (?,?,?,?,1,datetime('now'))
    ON CONFLICT(user_key) DO UPDATE SET cookies_json=excluded.cookies_json,luma_user_id=excluded.luma_user_id,label=COALESCE(?,user_cookies.label),updated_at=datetime('now')`,
    )
    .run(uid, parsed.cookiesJson, parsed.lumaUserId, label, label);
  const r = await syncEvents(d, uid, parsed.cookiesJson);
  if (r.error) return back("Saved, but the Luma sync failed: " + r.error);
  return back(`Synced ${r.synced} events. Thanks for contributing!`, true);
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

// ════════════════════════════════════════════════════════════════════════════
// Luma client + sync — ported from the Next app's lib/{luma,luma-auth,sync},
// then hardened for the one condition the local app never met: running
// unattended for weeks on a stored session. Server-side fetch to Luma's
// internal API using a contributor's stored cookies.
// ════════════════════════════════════════════════════════════════════════════
const LUMA_API = "https://api2.luma.com";

// The usr- id comes off the auth cookie itself. Luma removed /user/get-self
// (404 for every caller as of 2026-07-30, with multi-second stalls in the tail),
// so there is no API call to ask instead.
function selfIdFrom(cookiesJson) {
  try {
    const auth = (JSON.parse(cookiesJson).cookies || []).find((c) => c.name === "luma.auth-session-key");
    if (!auth) return null;
    const dot = auth.value.indexOf(".");
    const uid = dot === -1 ? auth.value : auth.value.slice(0, dot);
    return uid.startsWith("usr-") ? uid : null;
  } catch {
    return null;
  }
}

// The stored jar is a snapshot of the contributor's browser session, and Luma
// treats sessions as LIVE: api2 responses re-issue luma.* cookies as they
// rotate or extend, so a client that keeps replaying the frozen snapshot
// eventually presents a key Luma no longer honours. That is how the deployed
// sync died where local dev (cookies pasted minutes earlier) never did.
// cookieJar() is one sync pass's live view of the session: header() renders
// the request Cookie, absorb() folds any rotated luma.* values back in and
// marks the jar dirty so the caller persists what Luma last issued.
//
// Only luma.* cookies are kept, on load and on absorb. A whole-domain browser
// export drags in Cloudflare edge cookies — __cf_bm is a 30-minute, IP-bound
// bot-management token, and replaying a stale one from datacenter egress IPs
// reads as a scraper — plus Stripe/analytics noise. None of it authenticates
// anything, so load strips it and marks the jar dirty, healing pre-existing
// rows the first time they sync.
export function cookieJar(cookiesJson) {
  // exported for contract-the-luma-session-jar.test.ts
  let cookies;
  try {
    cookies = JSON.parse(cookiesJson).cookies || [];
  } catch {
    return null;
  }
  let dirty = cookies.some((c) => !c.name.startsWith("luma."));
  cookies = cookies.filter((c) => c.name.startsWith("luma."));
  return {
    header: () => cookies.map((c) => `${c.name}=${c.value}`).join("; "),
    absorb(res) {
      for (const line of res.headers.getSetCookie?.() || []) {
        const semi = line.indexOf(";");
        const pair = (semi === -1 ? line : line.slice(0, semi)).trim();
        const eq = pair.indexOf("=");
        if (eq < 1) continue;
        const name = pair.slice(0, eq),
          value = pair.slice(eq + 1);
        if (!name.startsWith("luma.")) continue; // api2 re-issues __cf_bm on every response; it must not enter the jar
        const attrs = semi === -1 ? "" : line.slice(semi + 1).toLowerCase();
        const at = cookies.findIndex((c) => c.name === name);
        if (!value || /max-age=(?:0|-\d+)(?:;|$)/.test(attrs)) {
          // an explicit deletion: record reality
          if (at !== -1) {
            cookies.splice(at, 1);
            dirty = true;
          }
          continue;
        }
        // expires metadata is inert (header() never enforces it) but keeping it
        // current is free here and is what a health surface would want to read.
        let expires = -1;
        const ma = attrs.match(/max-age=(\d+)/);
        if (ma) expires = Math.floor(Date.now() / 1000) + Number(ma[1]);
        else {
          const ex = line.match(/expires=([^;]+)/i);
          const t = ex ? Date.parse(ex[1]) : NaN;
          if (!Number.isNaN(t)) expires = Math.floor(t / 1000);
        }
        if (at === -1) {
          cookies.push({
            name,
            value,
            domain: ".luma.com",
            path: "/",
            expires,
            httpOnly: attrs.includes("httponly"),
            secure: attrs.includes("secure"),
            sameSite: "Lax",
          });
          dirty = true;
        } else if (cookies[at].value !== value) {
          cookies[at] = { ...cookies[at], value, expires };
          dirty = true;
        }
      }
    },
    get dirty() {
      return dirty;
    },
    json: () => JSON.stringify({ cookies, capturedAt: new Date().toISOString() }),
  };
}

// Write a rotated jar back so the NEXT sync sends what Luma last issued.
// Called on failure paths too: a rotation absorbed before the failure is
// still the freshest key we hold.
async function persistJar(d, userKey, jar) {
  if (!jar || !jar.dirty) return;
  await d.prepare(`UPDATE user_cookies SET cookies_json = ?, updated_at = datetime('now') WHERE user_key = ?`).run(jar.json(), userKey);
}

// auth is a cookieJar on the authenticated sync paths, or a plain Cookie
// header string ("" on the public, cookie-less endpoints). Jar responses are
// absorbed BEFORE the ok-check: a 4xx can still carry a rotation, and losing
// it because the call failed would strand the session one key behind.
async function lumaFetch(url, auth) {
  const jar = asText(auth) === null ? auth : null;
  const res = await fetch(url, { headers: { "Content-Type": "application/json", Cookie: jar ? jar.header() : auth, "x-luma-web-url": "https://lu.ma" } });
  if (jar) jar.absorb(res);
  if (!res.ok) {
    const b = await res.text().catch(() => "");
    throw new Error(`Luma ${res.status}: ${b.slice(0, 200)}`);
  }
  return res;
}
const toLumaUrl = (raw, id) => (!raw ? `https://lu.ma/${id}` : raw.startsWith("http") ? raw : `https://lu.ma/${raw}`);
function parseGuest(entryApiId, user) {
  return {
    id: entryApiId || user.api_id,
    name: user.name || null,
    email: user.email || null,
    avatar_url: user.avatar_url || null,
    bio_short: user.bio_short || null,
    website: user.website || null,
    twitter_handle: user.twitter_handle || null,
    linkedin_handle: user.linkedin_handle || null,
    instagram_handle: user.instagram_handle || null,
    tiktok_handle: user.tiktok_handle || null,
    youtube_handle: user.youtube_handle || null,
  };
}
function mapStatus(raw, ticketKey, role, isOwner) {
  if (isOwner) return "going";
  if (role) {
    const r = role.toLowerCase();
    if (r.includes("host") || r === "owner" || r === "manager" || r === "organizer") return "going";
  }
  if (!raw) return ticketKey ? "going" : "unknown";
  const s = raw.toLowerCase();
  if (s === "approved" || s === "going" || s === "attending") return "going";
  if (s === "invited") return "invited";
  if (s.includes("pending")) return "pending";
  if (s === "declined" || s === "rejected") return "declined";
  if (s === "waitlisted" || s === "waitlist") return "waitlisted";
  return ticketKey ? "going" : "unknown";
}
function parseEvents(data, selfId) {
  return (data.entries || []).map((entry) => {
    const event = entry.event || {},
      cover = entry.cover_image || event.cover_image || {};
    const geo = event.geo_address_info || {},
      gi = entry.guest_info || {};
    const id = entry.api_id || event.api_id;
    const ticketKey = gi.ticket_key || null;
    const approval = gi.approval_status || gi.calendar_status || null;
    const er = entry.role;
    // Luma's api2 sends `role` as either a record or a bare string, and it is
    // legacy and drifting (so both shapes stay handled). Parsed once here.
    const erRecord = asRecord(er);
    const roleType = erRecord ? erRecord.type : asText(er);
    const isManager = !!((erRecord && erRecord.is_manager) || entry.host_info || entry.manager_info);
    const hosts = entry.hosts || [];
    const isHost = isManager || roleType === "host" || (selfId != null && hosts.some((h) => h.api_id === selfId));
    const userStatus = mapStatus(approval, ticketKey, gi.role || gi.user_role || null, isHost);
    const preview: any[] = [];
    for (const g of entry.guests || entry.attending_guests || entry.preview_guests || event.guests || []) {
      const u = g.user || g,
        gid = g.api_id || u.api_id;
      if (gid) preview.push(parseGuest(gid, u));
    }
    const parsedHosts: any[] = [];
    for (const h of hosts) {
      if (h.api_id) parsedHosts.push(parseGuest(h.api_id, h));
    }
    return {
      id,
      name: event.name || event.title || "",
      description: event.description || event.description_md || null,
      start_at: entry.start_at || event.start_at || null,
      end_at: entry.end_at || event.end_at || null,
      location: geo.full_address || event.location || null,
      cover_url: cover.url || event.cover_url || null,
      url: toLumaUrl(event.url, id),
      geo_latitude: event.geo_latitude || null,
      geo_longitude: event.geo_longitude || null,
      ticket_key: ticketKey,
      user_status: userStatus,
      preview_guests: preview,
      hosts: parsedHosts,
    };
  });
}
export const SERENDIPITY_SYNC_LIMITS = Object.freeze({ futurePages: 6, pastPages: 4, pastGuestEvents: 4 });

async function fetchMyEvents(auth, selfId, walked: { pages: number } | null = null) {
  const all: any[] = [];
  for (const period of ["future", "past"]) {
    // page caps kept low: Cloudflare limits subrequests (fetch calls) per Worker
    // invocation. Ten fetches total stays well under the cap. Four past pages
    // restores the depth the original app used; the two-page Worker port silently
    // dropped the older half of an active contributor's history.
    let cursor: string | null = null,
      page = 0;
    const max = period === "past" ? SERENDIPITY_SYNC_LIMITS.pastPages : SERENDIPITY_SYNC_LIMITS.futurePages;
    while (page < max) {
      page++;
      if (walked) walked.pages++;
      const p = new URLSearchParams({ pagination_limit: "50", period });
      if (cursor) p.set("pagination_cursor", cursor);
      const data = asRecord(await (await lumaFetch(`${LUMA_API}/home/get-events?${p.toString()}`, auth)).json()) ?? {};
      all.push(...parseEvents(data, selfId));
      const next = asText(data.next_cursor);
      if (!data.has_more || !next) break;
      cursor = next;
    }
  }
  return all;
}
// Walk a roster, bounded by the invocation's remaining fetch budget. Returns
// the guests it could afford, whether the walk finished, and (when it did not)
// the cursor to resume from next tick. This looped `while (true)` with no cap
// until 2026-08-21: one 1,932-person event costs 20 fetches at 100 a page, and
// seven past events had parked on "Too many subrequests" because of it.
export async function fetchEventGuests(eventId, ticketKey, auth, opts: { budget?: Budget | null; cursor?: string | null } = {}) {
  const budget = opts.budget || null;
  const all: any[] = [];
  let cursor = opts.cursor || null;
  for (;;) {
    // Stop on the budget rather than on a page count, so a roster is paced by
    // what the invocation can actually spend instead of by a guessed constant.
    if (budget && budget.left <= 0) return { guests: all, done: false, cursor };
    // ticket_key ONLY when we have a real one. Sending ticket_key=null (the
    // literal, which URLSearchParams produces from a null value) makes Luma
    // 403 "you don't have access to see the guest list". Omitting it lets
    // access ride the auth session: a host sees their own event's list, and a
    // guest sees any event whose list is public to guests. (Verified against
    // api2.luma.com: same 7 guests with the key or with it omitted.)
    const p = new URLSearchParams({ event_api_id: eventId, pagination_limit: "100" });
    if (ticketKey) p.set("ticket_key", ticketKey);
    if (cursor) p.set("pagination_cursor", cursor);
    if (budget) budget.charge(1);
    const data = asRecord(await (await lumaFetch(`${LUMA_API}/event/get-guest-list?${p.toString()}`, auth)).json()) ?? {};
    for (const raw of asList(data.entries)) {
      const e = asRecord(raw);
      if (e) all.push(parseGuest(e.api_id, e.user || {}));
    }
    const next = asText(data.next_cursor);
    if (!data.has_more || !next) return { guests: all, done: true, cursor: null };
    cursor = next;
  }
}
// Luma stores the description as a ProseMirror JSON doc (top-level
// `description_mirror`), not markdown. Walk it to plain text: text nodes
// concatenate, hard breaks → \n, block nodes (paragraph/heading/list item)
// → trailing \n\n so paragraphs survive.
function pmToText(node) {
  if (!asRecord(node)) return "";
  if (node.type === "text") return node.text || "";
  if (/hard.?break|hardBreak/.test(node.type || "")) return "\n";
  let s = (node.content || []).map(pmToText).join("");
  if (/paragraph|heading|listItem|list_item|blockquote|codeBlock|code_block/.test(node.type || "")) s += "\n\n";
  return s;
}

// fetch ONE event's full detail for its description (the list endpoint omits it).
// returns plain-text description, or null. one subrequest per call.
async function fetchEventDescription(eventId, auth) {
  const p = new URLSearchParams({ event_api_id: eventId });
  let res;
  // deleted/private events 400/404 — lumaFetch throws; treat as "no description".
  try {
    res = await lumaFetch(`${LUMA_API}/event/get?${p.toString()}`, auth);
  } catch {
    return null;
  }
  const data = await res.json();
  const e = data.event || {};
  let txt = data.description_md || data.description || e.description_md || e.description || "";
  if (!txt && data.description_mirror) txt = pmToText(data.description_mirror);
  txt = String(txt || "")
    .replace(/(?<![ \t])[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return txt || null;
}

// resolve a pasted Luma link/slug/id to an evt- id. direct match if the input
// already contains one (e.g. .../event/evt-XXX or a raw id); otherwise pull the
// slug and scrape the public event page (lu.ma 301s to luma.com), which carries
// the evt- id in its markup. one subrequest only when scraping is needed.
async function resolveLumaEventId(input) {
  const s = (input || "").trim();
  if (!s) return null;
  const direct = s.match(/evt-[A-Za-z0-9]{6,}/);
  if (direct) return direct[0];
  let slug = s;
  const um = s.match(/(?:lu\.ma|luma\.com)\/([A-Za-z0-9][A-Za-z0-9._-]*)/i);
  if (um) slug = um[1];
  slug = slug.replace(/[?#].*$/, "");
  if (!/^[A-Za-z0-9._-]+$/.test(slug)) return null;
  try {
    const r = await fetch(`https://luma.com/${encodeURIComponent(slug)}`, {
      headers: { "user-agent": "AadharshBot/1.0 (+https://aadhar.sh/bot)" },
      redirect: "follow",
    });
    if (!r.ok) return null;
    const m = (await r.text()).match(/evt-[A-Za-z0-9]{6,}/);
    return m ? m[0] : null;
  } catch {
    return null;
  }
}

// fetch one public event by link → our event shape (no cookies; /event/get is
// public). brings event details + hosts; the full guest list still needs a
// contributor going to that event (it requires auth + a ticket_key).
async function fetchEventByLink(input) {
  const id = await resolveLumaEventId(input);
  if (!id) return { error: "no Luma event found at that link" };
  let res;
  try {
    res = await lumaFetch(`${LUMA_API}/event/get?event_api_id=${id}`, "");
  } catch (e) {
    return { error: e instanceof Error ? e.message : String(e) };
  }
  const data = await res.json();
  const e = data.event || {};
  if (!e.api_id) return { error: "event not found" };
  const geo = e.geo_address_info || {};
  let desc = data.description_md || e.description_md || "";
  if (!desc && data.description_mirror) desc = pmToText(data.description_mirror);
  desc =
    String(desc || "")
      .replace(/(?<![ \t])[ \t]+\n/g, "\n")
      .replace(/\n{3,}/g, "\n\n")
      .trim() || null;
  const hosts = (data.hosts || []).map((h) => parseGuest(h.api_id, h)).filter((g) => g.id);
  return {
    event: {
      id: e.api_id,
      name: e.name || "",
      description: desc,
      start_at: e.start_at || null,
      end_at: e.end_at || null,
      location: geo.full_address || geo.address || null,
      cover_url: e.cover_url || (e.cover_image && e.cover_image.url) || null,
      url: e.url ? toLumaUrl(e.url, e.api_id) : `https://lu.ma/${e.api_id}`,
      geo_latitude: (e.coordinate && e.coordinate.latitude) || null,
      geo_longitude: (e.coordinate && e.coordinate.longitude) || null,
      hosts,
    },
  };
}

// ── calendar / discovery expansion ──────────────────────────────────────────
// A pasted Luma URL can name a whole CALENDAR (lu.ma/<slug> → cal-XXX) or a
// discovery CATEGORY / PLACE page (luma.com/crypto, luma.com/nyc). Both expand
// to many events. We classify by the page's __NEXT_DATA__ `kind` (one
// authoritative marker in initialData) and route to the matching list endpoint,
// hard-capped so a 493-event category can't flood the pool. Expanded events land
// as user_status 'unknown' — the same "in the pool, nobody's confirmed going"
// tier link-adds use (rendered "browsed / not RSVP'd", sorted below real RSVPs).
const LIST_CAP = 30; // most events pulled from ONE calendar/category/place URL
const POOL_CAP = 60; // most events pulled across a whole submission
// whole-globe viewport: /discover/get-paginated-events is map-region driven, so
// a world box asks for every event in the category/place, ranked by Luma.
const DISCOVER_BOX = "north=85&south=-85&east=179&west=-179";

// classify a pasted Luma URL with ONE page fetch. Returns {kind,id,slug} where
// kind is 'event'|'calendar'|'category'|'place' (id is the evt-/cal- id; slug
// drives discovery), or null when it isn't a recognizable Luma surface. lu.ma
// 301s to luma.com, whose HTML carries the __NEXT_DATA__ we read.
async function resolveLumaSource(input) {
  const s = (input || "").trim();
  if (!s) return null;
  const evt = s.match(/evt-[A-Za-z0-9]{6,}/);
  if (evt) return { kind: "event", id: evt[0], slug: null };
  let slug = s;
  const um = s.match(/(?:lu\.ma|luma\.com)\/([A-Za-z0-9][A-Za-z0-9._-]*)/i);
  if (um) slug = um[1];
  slug = slug.replace(/[?#].*$/, "");
  if (!/^[A-Za-z0-9._-]+$/.test(slug)) return null;
  let text;
  try {
    const r = await fetch(`https://luma.com/${encodeURIComponent(slug)}`, {
      headers: { "user-agent": "AadharshBot/1.0 (+https://aadhar.sh/bot)" },
      redirect: "follow",
    });
    if (!r.ok) return null;
    text = await r.text();
  } catch {
    return null;
  }
  // pageProps.initialData.kind is emitted once and names the page type. Places
  // use the hyphenated "discover-place"; categories are "category".
  const km = text.match(/"kind":"(event|calendar|category|discover-place)"/);
  const kind = km ? km[1] : null;
  if (kind === "calendar") {
    const m = text.match(/"kind":"calendar"[\s\S]{0,240}?"api_id":"(cal-[A-Za-z0-9]+)"/);
    return m ? { kind, id: m[1], slug } : null;
  }
  if (kind === "category" || kind === "discover-place") return { kind, id: null, slug };
  // event page (or an older cache with no kind marker): pull the evt- id.
  const m = text.match(/evt-[A-Za-z0-9]{6,}/);
  return m ? { kind: "event", id: m[0], slug } : null;
}

// paginate a public user calendar's events via /calendar/get-items — no auth.
// Entry shape == parseEvents' input, so hosts + featured guests carry through.
// Upcoming events lead; once they run out we backfill with past ones up to `cap`,
// so a plain calendar link still lands events even for a past-only series (e.g.
// newinterfaces, whose run is over) instead of returning empty. Stops at `cap`
// (subrequest budget).
async function fetchCalendarEvents(calId, cap) {
  const all: any[] = [];
  for (const period of ["future", "past"]) {
    if (all.length >= cap) break;
    let cursor = null;
    while (all.length < cap) {
      const p = new URLSearchParams({ calendar_api_id: calId, period, pagination_limit: "50" });
      if (cursor) p.set("pagination_cursor", cursor);
      let data;
      try {
        data = await (await lumaFetch(`${LUMA_API}/calendar/get-items?${p.toString()}`, "")).json();
      } catch {
        break;
      } // rate-limit / transient error: keep whatever we have
      all.push(...parseEvents(data, null));
      if (!data.has_more || !data.next_cursor) break;
      cursor = data.next_cursor;
    }
  }
  return all.slice(0, cap);
}

// paginate a discovery category/place's events globally via
// /discover/get-paginated-events?slug=…&<worldbox>. Same entry shape as the
// calendar feed. Discovery is upcoming-oriented; drop anything already past so
// the pool isn't seeded with stale events.
async function fetchDiscoverEvents(slug, cap) {
  const cutoff = Date.now() - 12 * 3600 * 1000;
  const all: any[] = [];
  let cursor = null,
    pages = 0;
  while (all.length < cap && pages < 3) {
    pages++;
    const p = new URLSearchParams({ slug, pagination_limit: "50" });
    if (cursor) p.set("pagination_cursor", cursor);
    let data;
    try {
      data = await (await lumaFetch(`${LUMA_API}/discover/get-paginated-events?${p.toString()}&${DISCOVER_BOX}`, "")).json();
    } catch {
      break;
    }
    for (const e of parseEvents(data, null)) {
      if (!e.start_at || Date.parse(e.start_at) >= cutoff) all.push(e);
    }
    if (!data.has_more || !data.next_cursor) break;
    cursor = data.next_cursor;
  }
  return all.slice(0, cap);
}

// single-statement attendee upsert (batch-friendly — no read-then-write).
// preserves private email + first_seen_at on conflict and refreshes public
// profile fields. The legacy times_seen column is preserved too, but public
// reads derive the count from event_attendees so it cannot drift.
const UPSERT_ATTENDEE = `INSERT INTO attendees (id,name,email,avatar_url,bio_short,website,twitter_handle,linkedin_handle,instagram_handle,tiktok_handle,youtube_handle,first_seen_at,times_seen)
 VALUES (?,?,?,?,?,?,?,?,?,?,?,datetime('now'),1)
 ON CONFLICT(id) DO UPDATE SET name=excluded.name,avatar_url=excluded.avatar_url,bio_short=excluded.bio_short,website=excluded.website,
   twitter_handle=excluded.twitter_handle,linkedin_handle=excluded.linkedin_handle,instagram_handle=excluded.instagram_handle,
   tiktok_handle=excluded.tiktok_handle,youtube_handle=excluded.youtube_handle`;
const attendeeStmt = (d, g) =>
  d.stmt(
    UPSERT_ATTENDEE,
    g.id,
    g.name || "Unknown",
    g.email,
    g.avatar_url,
    g.bio_short,
    g.website,
    g.twitter_handle,
    g.linkedin_handle,
    g.instagram_handle,
    g.tiktok_handle,
    g.youtube_handle,
  );
const UPSERT_EVENT = `INSERT INTO events (id,name,description,start_at,end_at,location,cover_url,url,geo_latitude,geo_longitude,ticket_key,user_status,synced_at)
 VALUES (?,?,?,?,?,?,?,?,?,?,?,?,datetime('now'))
 ON CONFLICT(id) DO UPDATE SET name=excluded.name,description=COALESCE(excluded.description,events.description),start_at=excluded.start_at,end_at=excluded.end_at,
   location=excluded.location,cover_url=excluded.cover_url,url=excluded.url,geo_latitude=excluded.geo_latitude,geo_longitude=excluded.geo_longitude,
   ticket_key=COALESCE(events.ticket_key,excluded.ticket_key),
   user_status=CASE WHEN events.user_status='going' OR excluded.user_status='going' THEN 'going'
     WHEN events.user_status='invited' OR excluded.user_status='invited' THEN 'invited'
     WHEN events.user_status='pending' OR excluded.user_status='pending' THEN 'pending'
     WHEN events.user_status='waitlisted' OR excluded.user_status='waitlisted' THEN 'waitlisted' ELSE excluded.user_status END,
   synced_at=datetime('now')`;

// sync one contributor's events into the pool. All writes are collected then
// run via d.batch() (one D1 call per 50 statements; see db()). Returns
// {synced} or {error}.
//
// The pool is counted before and after INSIDE the write batch, so how many of
// the fetched events were new costs no extra D1 call. `jarWritten` says the
// stored jar changed: Luma rotated a key (the session staying warm) or a legacy
// row shed its non-luma cookies on load.
async function syncEvents(d, userKey, cookiesJson) {
  const jar = cookieJar(cookiesJson);
  if (!jar || !jar.header()) return { error: "bad cookie json" };
  const walked = { pages: 0 };
  try {
    const selfId = selfIdFrom(cookiesJson);
    const events = await fetchMyEvents(jar, selfId, walked);
    const count = () => d.stmt(`SELECT COUNT(*) AS n FROM events`);
    const S: any[] = [count()];
    if (selfId) {
      S.push(
        d.stmt(
          `INSERT INTO settings (key,value,updated_at) VALUES (?,?,datetime('now')) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=datetime('now')`,
          `luma_user_id_${userKey}`,
          selfId,
        ),
      );
      S.push(
        d.stmt(
          `INSERT INTO contributors (luma_user_id,first_seen_at,last_seen_at) VALUES (?,datetime('now'),datetime('now')) ON CONFLICT(luma_user_id) DO UPDATE SET last_seen_at=datetime('now')`,
          selfId,
        ),
      );
    }
    for (const e of events) {
      S.push(
        d.stmt(
          UPSERT_EVENT,
          e.id,
          e.name,
          e.description,
          e.start_at,
          e.end_at,
          e.location,
          e.cover_url,
          e.url,
          e.geo_latitude,
          e.geo_longitude,
          e.ticket_key,
          e.user_status,
        ),
      );
      S.push(
        d.stmt(
          `INSERT INTO event_contributions (event_id,user_key,contributed_at) VALUES (?,?,datetime('now')) ON CONFLICT(event_id,user_key) DO UPDATE SET contributed_at=datetime('now')`,
          e.id,
          userKey,
        ),
      );
      for (const h of e.hosts) {
        if (!h.id || h.id === selfId) continue;
        S.push(attendeeStmt(d, h));
        S.push(
          d.stmt(
            `INSERT INTO event_attendees (event_id,attendee_id,is_host) VALUES (?,?,1) ON CONFLICT(event_id,attendee_id) DO UPDATE SET is_host=1`,
            e.id,
            h.id,
          ),
        );
      }
      for (const g of e.preview_guests) {
        if (!g.id || g.id === selfId) continue;
        S.push(attendeeStmt(d, g));
        S.push(d.stmt(`INSERT INTO event_attendees (event_id,attendee_id) VALUES (?,?) ON CONFLICT(event_id,attendee_id) DO NOTHING`, e.id, g.id));
      }
    }
    S.push(count());
    const results = await d.batch(S);
    await persistJar(d, userKey, jar);
    const before = poolCount(results[0]),
      after = poolCount(results[results.length - 1]);
    // Undefined rather than guessed when either count is unreadable: a span
    // saying nothing about new events is honest, one saying 0 is not. Clamped
    // to what this pass fetched, since a link-add landing between the two
    // counts would otherwise be credited to the sync.
    const added = before === null || after === null ? undefined : Math.min(events.length, Math.max(0, after - before));
    return { synced: events.length, new: added, pages: walked.pages, jarWritten: jar.dirty, statements: S.length };
  } catch (err) {
    await persistJar(d, userKey, jar).catch(() => {});
    return { error: err instanceof Error ? err.message : String(err), pages: walked.pages, jarWritten: jar.dirty };
  }
}
function poolCount(result): number | null {
  const n = Number(result?.results?.[0]?.n);
  return Number.isFinite(n) ? n : null;
}

// add events to the pool from pasted Luma links (no cookies needed). Each URL is
// classified: a single event pulls that event; a calendar / discovery category /
// place URL expands into its events, capped (LIST_CAP per URL, POOL_CAP total) so
// a 493-event category can't flood the pool. caps at 8 URLs/submission to stay
// under the per-invocation subrequest limit. records each event + its hosts +
// featured guests + a contribution by this uid. Returns {added,names,sources,failed}.
async function addEventsByLink(d, uid, raw) {
  const urls = (raw || "")
    .split(/[\s,]+/)
    .map((s) => s.trim())
    .filter(Boolean)
    .slice(0, 8);
  const S: any[] = [],
    names: string[] = [],
    sources: string[] = [],
    failed: string[] = [];
  let total = 0;
  for (const u of urls) {
    if (total >= POOL_CAP) break;
    let src;
    try {
      src = await resolveLumaSource(u);
    } catch {
      src = null;
    }
    if (!src) {
      failed.push(u.replace(/^https?:\/\//, "").slice(0, 32));
      continue;
    }
    const room = POOL_CAP - total;
    let events: any[] = [];
    try {
      // pass the resolved evt- id (not the URL) so fetchEventByLink skips a re-scrape.
      if (src.kind === "event") {
        const r = await fetchEventByLink(src.id);
        if (r && r.event) events = [r.event];
      } else if (src.kind === "calendar") events = await fetchCalendarEvents(src.id, Math.min(LIST_CAP, room));
      else events = await fetchDiscoverEvents(src.slug, Math.min(LIST_CAP, room)); // category | place
    } catch {
      events = [];
    }
    if (!events.length) {
      failed.push((src.slug || u.replace(/^https?:\/\//, "")).slice(0, 32));
      continue;
    }
    for (const e of events) {
      // pooled-by-link events are user_status 'unknown' (the submitter isn't
      // necessarily going); a later cookie-sync by an attendee upgrades it + fills
      // the guest list. Descriptions backfill via /sync-descriptions.
      S.push(
        d.stmt(
          UPSERT_EVENT,
          e.id,
          e.name,
          e.description || null,
          e.start_at,
          e.end_at,
          e.location,
          e.cover_url,
          e.url,
          e.geo_latitude,
          e.geo_longitude,
          null,
          "unknown",
        ),
      );
      S.push(
        d.stmt(
          `INSERT INTO event_contributions (event_id,user_key,contributed_at) VALUES (?,?,datetime('now')) ON CONFLICT(event_id,user_key) DO UPDATE SET contributed_at=datetime('now')`,
          e.id,
          uid,
        ),
      );
      for (const h of e.hosts || []) {
        if (!h.id) continue;
        S.push(attendeeStmt(d, h));
        S.push(
          d.stmt(
            `INSERT INTO event_attendees (event_id,attendee_id,is_host) VALUES (?,?,1) ON CONFLICT(event_id,attendee_id) DO UPDATE SET is_host=1`,
            e.id,
            h.id,
          ),
        );
      }
      for (const g of e.preview_guests || []) {
        if (!g.id) continue;
        S.push(attendeeStmt(d, g));
        S.push(d.stmt(`INSERT INTO event_attendees (event_id,attendee_id) VALUES (?,?) ON CONFLICT(event_id,attendee_id) DO NOTHING`, e.id, g.id));
      }
    }
    total += events.length;
    if (src.kind === "event") names.push(events[0].name || events[0].id);
    else sources.push(`${src.slug} (${events.length})`);
  }
  if (S.length) await d.batch(S);
  return { added: total, names, sources, failed };
}

// POST /serendipity/add-event — public: add events to the pool by Luma link.
async function handleAddEvent(request, env, d, uid) {
  const back = (msg, toDash?) =>
    new Response(null, { status: 303, headers: { location: `${PREFIX}${toDash ? "" : "/contribute"}?msg=${encodeURIComponent(msg)}` } });
  const capped = await cappedRequestBody(request);
  if (!capped) return back("That form was too large");
  let form;
  try {
    form = await capped.formData();
  } catch {
    return back("Couldn't read the form");
  }
  const raw = (form.get("links") || "").toString();
  if (!raw.trim()) return back("Paste at least one Luma event, calendar, or discovery-page link");
  let r;
  try {
    r = await addEventsByLink(d, uid, raw);
  } catch (e) {
    return back("Add failed: " + (e instanceof Error ? e.message : String(e)));
  }
  if (!r.added) return back("Couldn't resolve those. Make sure they're public Luma event, calendar, or discovery-page links");
  let msg = `Added ${r.added} event${r.added === 1 ? "" : "s"} to the pool`;
  const bits = [...r.names.slice(0, 2), ...r.sources.slice(0, 2)];
  if (bits.length) msg += `: ${bits.join(", ")}${r.names.length + r.sources.length > bits.length ? " …" : ""}`;
  if (r.failed.length) msg += ` · ${r.failed.length} couldn't be resolved`;
  return back(msg, true);
}

const GUEST_SYNC_KEY = "serendipity_guest_sync_";

// Cancellation pruning is only correct when this pass saw the ENTIRE roster in
// one invocation. `done` alone is not enough: a pass that RESUMED from a cursor
// also ends done while holding only the tail. Exported for the same reason
// staleGuestIds is, since between them they are the destructive half.
export function mayPruneRoster(page, resumedFrom) {
  return !!(page && page.done && !resumedFrom);
}

// A budget-limited pass parks its progress as `partial:<seen>@<cursor>`. Read it
// back so the next tick resumes mid-roster instead of re-buying pages it already
// paid for. Every other marker (`ok:`, `error:`, missing) starts from the top.
// `seen` is the running total across ticks, so a resumed walk that finishes can
// still record an honest count rather than the size of its own tail.
export function parseGuestSyncMark(value) {
  const mark = asText(value);
  const rest = mark && mark.startsWith("partial:") ? mark.slice(8) : null;
  if (!rest) return { cursor: null, seen: 0 };
  const at = rest.indexOf("@");
  // slice past the FIRST separator only: a Luma cursor is opaque and may hold
  // one of its own, and splitting on every "@" would truncate it into garbage.
  const cursor = at < 0 ? "" : rest.slice(at + 1);
  if (!cursor) return { cursor: null, seen: 0 };
  const seen = parseInt(rest.slice(0, at), 10);
  return { cursor, seen: Number.isFinite(seen) && seen > 0 ? seen : 0 };
}

// The roster endpoint is authoritative. Work out which old non-host links must
// disappear after the fresh list has been inserted; otherwise cancellations stay
// on the public page forever. Exported because the destructive half of a roster
// replacement deserves a deterministic contract test.
export function staleGuestIds(existingIds, nextGuests, selfId = null) {
  const current = new Set(nextGuests.map((g) => g && g.id).filter((id) => id && id !== selfId));
  return existingIds.filter((id) => id && !current.has(id));
}

async function markGuestSync(d, eventId, value) {
  return d
    .prepare(
      `INSERT INTO settings (key,value,updated_at) VALUES (?,?,datetime('now'))
     ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=datetime('now')`,
    )
    .run(GUEST_SYNC_KEY + eventId, value);
}

// Sync one event's guest list (batched writes), paced by the invocation's fetch
// budget. Returns {synced,...}, {error}, or {skipped} when there was no budget
// left to try. A skip deliberately writes NO marker: see the catch below.
async function syncGuests(d, eventId, userKey, cookiesJson, budget: Budget | null = null) {
  const jar = cookieJar(cookiesJson);
  if (!jar || !jar.header()) return { error: "bad cookie json" };
  // Ahead of the row lookup, so a skip costs nothing at all.
  if (budget && budget.left <= 0) return { skipped: "budget" };
  // The resume marker rides the row lookup that was already happening, so
  // reading it costs no D1 call of its own per event in the sweep.
  const ev = await d
    .prepare(
      `SELECT e.ticket_key, e.user_status, s.value AS mark
       FROM events e LEFT JOIN settings s ON s.key = ?
      WHERE e.id = ?`,
    )
    .get(GUEST_SYNC_KEY + eventId, eventId);
  if (!ev) return { error: "event not found" };
  if (ev.user_status !== "going") return { error: `status is ${ev.user_status}, not going` };
  // no ticket_key gate: events you HOST/manage (and link-added ones) have no
  // ticket_key of your own, but the list still loads over the auth session.
  // fetchEventGuests omits a missing key rather than sending null (which 403s).
  const selfId = selfIdFrom(cookiesJson);
  const { cursor: resume, seen: alreadySeen } = parseGuestSyncMark(ev.mark);
  try {
    const page = await fetchEventGuests(eventId, ev.ticket_key, jar, { budget, cursor: resume });
    const guests = page.guests;
    const total = alreadySeen + guests.length;
    const S: any[] = [];
    for (const g of guests) {
      if (!g.id || g.id === selfId) continue;
      S.push(attendeeStmt(d, g));
      S.push(d.stmt(`INSERT INTO event_attendees (event_id,attendee_id) VALUES (?,?) ON CONFLICT(event_id,attendee_id) DO NOTHING`, eventId, g.id));
    }
    await d.batch(S);
    // Insert first, then remove links absent from the authoritative response.
    // A failure can leave stale rows behind, but it can never erase a valid row
    // before its replacement was safely written.
    //
    // "Authoritative" holds ONLY for a walk that covered the whole roster inside
    // one invocation. A budget-limited pass holds one page, and a RESUMED pass
    // holds just the tail, so pruning against either would delete every guest the
    // earlier pages had already stored -- 1,932 rows down to 100 on the event
    // that prompted this. Both cases keep their inserts, which are upsert-only
    // and safe per page, and defer the prune to the next full walk. The cost is
    // that a roster too large to walk in one budget never prunes cancellations;
    // at 100 a page and a one-contributor sweep budget of 22 (guestSweepBudget),
    // that starts above ~2,200 guests.
    const fullWalk = mayPruneRoster(page, resume);
    let stale: any[] = [];
    if (fullWalk) {
      const existing = await d.prepare("SELECT attendee_id FROM event_attendees WHERE event_id = ? AND is_host = 0").all(eventId);
      stale = staleGuestIds(
        existing.map((r) => r.attendee_id),
        guests,
        selfId,
      );
      await d.batch(stale.map((id) => d.stmt("DELETE FROM event_attendees WHERE event_id = ? AND attendee_id = ? AND is_host = 0", eventId, id)));
    }
    await markGuestSync(d, eventId, page.done ? `ok:${total}` : `partial:${total}@${page.cursor}`);
    await persistJar(d, userKey, jar);
    if (!page.done) return { synced: guests.length, total, partial: true };
    return { synced: total, removed: stale.length, pruned: fullWalk };
  } catch (err) {
    await persistJar(d, userKey, jar).catch(() => {});
    const m = err instanceof Error ? err.message : String(err);
    // A platform ceiling means our budget was wrong, never that this event is
    // broken. Marking it parks a healthy roster in the past-event retry queue,
    // which selects on `NOT LIKE 'ok:%'`, so it returns every tick, spends the
    // budget again and fails again. That loop is what stranded seven events.
    //
    // Routed through the ledger when there is one, so a ceiling that arrives
    // early also records the overrun, and through the bare predicate when there
    // is not. Both answer the same question; only the first can also notice
    // that our count disagreed with the platform's.
    if (budget ? budget.fault(err) === "cap" : isSubrequestLimit(err)) return { skipped: "subrequests" };
    const error = m.includes("403") ? "GUEST_LIST_RESTRICTED" : m;
    await markGuestSync(d, eventId, `error:${error.slice(0, 180)}`).catch(() => {});
    return { error };
  }
}

// throttled description backfill. the list-sync omits descriptions, and fetching
// detail for every event in one go would blow the per-invocation subrequest cap,
// so each call fills up to `limit` events (one Luma fetch each) and reports how
// many remain — re-run until remaining hits 0. Returns {scanned,filled,remaining}.
async function syncDescriptions(d, userKey, cookiesJson, limit) {
  const jar = cookieJar(cookiesJson);
  if (!jar || !jar.header()) return { error: "bad cookie json" };
  try {
    // only events we haven't attempted yet (desc_synced_at marks the attempt, so
    // events with no description / deleted events don't get re-scanned forever).
    // newest/soonest first — those are the events people are deciding on now.
    const todo = await d.prepare(`SELECT id FROM events WHERE description IS NULL AND desc_synced_at IS NULL ORDER BY start_at DESC LIMIT ?`).all(limit);
    let filled = 0;
    const S: any[] = [];
    for (const row of todo) {
      let desc = null;
      try {
        desc = await fetchEventDescription(row.id, jar);
      } catch {
        desc = null;
      } // never let one event abort the batch
      // always stamp the attempt; set description only when we got text.
      S.push(d.stmt(`UPDATE events SET description = COALESCE(?, description), desc_synced_at = datetime('now') WHERE id = ?`, desc, row.id));
      if (desc) filled++;
    }
    if (S.length) await d.batch(S);
    await persistJar(d, userKey, jar);
    const rem = await d.prepare(`SELECT COUNT(*) AS n FROM events WHERE description IS NULL AND desc_synced_at IS NULL`).get();
    return { scanned: todo.length, filled, remaining: rem?.n || 0 };
  } catch (err) {
    await persistJar(d, userKey, jar).catch(() => {});
    return { error: err instanceof Error ? err.message : String(err) };
  }
}

// secret-gated: POST /serendipity/sync-descriptions?key=SECRET[&n=30]
// fills up to n (default 30, max 45) missing descriptions per call.
async function handleSyncDescriptions(request, env, d) {
  const url = new URL(request.url);
  const refused = adminRefusal(request, env);
  if (refused) return refused;
  const limit = Math.min(45, Math.max(1, parseInt(url.searchParams.get("n") || "30", 10) || 30));
  // any enabled cookie can read public event detail; use the first available.
  const set = await d.prepare("SELECT user_key, cookies_json, label FROM user_cookies WHERE enabled = 1 LIMIT 1").get();
  if (!set) return jsonResponse({ ok: false, error: "no enabled cookies" }, 400);
  const r = await syncDescriptions(d, set.user_key, set.cookies_json, limit);
  return jsonResponse({ ok: !r.error, via: set.label, ...r });
}

// ── event tags: Clef's topic + format, decided once and stored ──────────────
// serendipity/event-tags.ts carries the argument. What lives here is the D1 half:
// which events are owed a tag, and writing the answers down.
//
// An event is owed a tag when it has none, or when the hash of the request it
// WOULD send differs from the hash stored beside its tag. Its description has
// to have been attempted first (desc_synced_at), otherwise every event would be
// tagged on its name alone and then re-tagged a tick later when the description
// landed, paying twice for the worse answer.
//
// Soonest upcoming first, then most recent past: an upcoming event is what an
// agent is filtering for right now, and a past one is backfill.
const TAG_DEFAULT = 12;
const TAG_MAX = 30;
// Hashing is cheap and native, but the candidate scan is still bounded so a pool
// of thousands cannot turn one tick into a CPU problem on Workers Free.
const TAG_SCAN = 300;

export async function tagEvents(d, env, limit) {
  if (!env?.AI) return { skipped: "no AI binding" };
  await d.raw.prepare(EVENT_TAGS_DDL).run();
  const rows = await d
    .prepare(
      `SELECT e.id, e.name, e.description, e.location, t.input_hash
       FROM events e LEFT JOIN event_tags t ON t.event_id = e.id
      WHERE e.description IS NOT NULL OR e.desc_synced_at IS NOT NULL
      ORDER BY (e.start_at IS NOT NULL AND datetime(e.start_at) >= datetime('now')) DESC,
               CASE WHEN datetime(e.start_at) >= datetime('now') THEN datetime(e.start_at) END ASC,
               datetime(e.start_at) DESC
      LIMIT ?`,
    )
    .all(TAG_SCAN);
  const owed: { id: string; request: ReturnType<typeof buildTagRequest>; hash: string }[] = [];
  for (const r of rows) {
    const request = buildTagRequest(r);
    const hash = await tagInputHash(request);
    if (hash !== r.input_hash) owed.push({ id: r.id, request, hash });
  }
  const batch = owed.slice(0, limit);
  // Concurrent, one event per call (see buildTagRequest for why not one call
  // for all of them). At most TAG_MAX, well inside Workers AI's rate limits.
  const results = await Promise.all(batch.map((o) => askClef(o.request, env)));
  const S: any[] = [];
  const failed: Record<string, number> = {};
  results.forEach((r, i) => {
    if ("error" in r) {
      failed[r.error] = (failed[r.error] || 0) + 1;
      return;
    }
    const t = r.tag;
    S.push(
      d.stmt(
        `INSERT INTO event_tags (event_id, topic, topic_confidence, format, format_confidence, model, input_hash, probabilities, tagged_at)
       VALUES (?,?,?,?,?,?,?,?,datetime('now'))
       ON CONFLICT(event_id) DO UPDATE SET topic=excluded.topic, topic_confidence=excluded.topic_confidence,
         format=excluded.format, format_confidence=excluded.format_confidence, model=excluded.model,
         input_hash=excluded.input_hash, probabilities=excluded.probabilities, tagged_at=excluded.tagged_at`,
        batch[i].id,
        t.topic,
        t.topic_confidence,
        t.format,
        t.format_confidence,
        t.model,
        batch[i].hash,
        JSON.stringify(t.probabilities),
      ),
    );
  });
  if (S.length) await d.batch(S);
  // `remaining` is counted within the scan window, which is the honest bound:
  // past TAG_SCAN rows this run did not look, so it cannot say.
  return { scanned: rows.length, asked: batch.length, tagged: S.length, failed, remaining: owed.length - S.length };
}

// secret-gated: POST /serendipity/tag[?n=12], secret in x-sync-key. The cron
// reaches it by self-dispatch so the tag pass gets its own subrequest ceiling.
async function handleTag(request, env, d) {
  const refused = adminRefusal(request, env);
  if (refused) return refused;
  const n = parseInt(new URL(request.url).searchParams.get("n") || "", 10);
  const limit = Math.min(TAG_MAX, Math.max(1, Number.isFinite(n) ? n : TAG_DEFAULT));
  const r = await tagEvents(d, env, limit);
  return jsonResponse({ ok: !("skipped" in r), ...r });
}

// ── bio passes: Clairic reads the company, Clef the role, out of each bio ───
// serendipity/companies.ts and roles.ts have the requests and the
// measurements. Same shape as the tag pass: one answer per bio, stored beside
// the hash of the request that produced it, asked again only when that hash
// moves. The two passes share askOwedBios, so both walk the pool in one order.
//
// Never-asked bios first, people at an upcoming event first among them, then
// the oldest answers, with no upcoming key: a big upcoming roster ranked
// above them would hold the scan window for good. The oldest-first tail is what makes an instructions
// change re-ask the whole pool through a bounded scan: every answer from
// before the change is older than every answer after it. A bio edited after
// its answer is re-asked only once its turn in that rotation comes round.
//
// 40 a run per pass, each one Workers AI call: 160 a day on the 6-hourly
// tick, so the 5,116 bios of 2026-10-30 take about a month by cron alone and
// the roster's upcoming people a tick or two. POST /serendipity/companies?n=45
// (or /roles) by hand is the faster backfill.
const BIO_PASS_DEFAULT = 40;
const BIO_PASS_MAX = 45;
const BIO_PASS_SCAN = 300;

// The people a bio pass can ask about, for askOwedBios. Its WHERE must match
// the query's word for word, or SQLite won't use it. Migration 0006.
export const ATTENDEE_BIO_INDEX_DDL =
  "CREATE INDEX IF NOT EXISTS idx_attendees_bio ON attendees(id, bio_short) WHERE bio_short IS NOT NULL AND trim(bio_short) <> ''";

// Eight in flight, the width the baseline tools measured with no failures.
// clef.ts records "Capacity temporarily exceeded" at 29 concurrent calls.
const BIO_PASS_WIDTH = 8;

/** The bios a pass owes an answer, asked `width` at a time. Each answer comes
 *  back with the attendee and the hash its row must store; failures are
 *  counted by cause. The table and stamp names are constants, never input. */
async function askOwedBios<Q extends object, P>(
  d,
  limit: number,
  pass: {
    table: "attendee_companies" | "attendee_roles";
    stamp: "extracted_at" | "classified_at";
    build: (bio: string) => Q;
    ask: (request: Q) => Promise<{ prediction: P } | { error: string }>;
  },
) {
  // The three groups of the order above, each its own branch so each reads
  // only its own rows: upcoming rosters from idx_events_start (the date bound
  // lets the index narrow; the datetime test is the real one), never-asked
  // bios from idx_attendees_bio, oldest answers from the stamp index. Sorting
  // one join of the whole pool read 42,255 D1 rows a call on 2026-12-11; this
  // read 6,738 on a copy of the same data, 14,981 once nothing is never-asked.
  // The upcoming people come round again in the second branch, so the first
  // copy wins.
  const BIO = "a.bio_short IS NOT NULL AND trim(a.bio_short) <> ''";
  const neverAsked = `NOT EXISTS (SELECT 1 FROM ${pass.table} c WHERE c.attendee_id = a.id)`;
  const picked = await d
    .prepare(
      `SELECT id, bio_short, input_hash FROM (
         SELECT * FROM (SELECT a.id, a.bio_short, NULL AS input_hash
             FROM events e CROSS JOIN event_attendees ea ON ea.event_id = e.id CROSS JOIN attendees a ON a.id = ea.attendee_id
            WHERE e.start_at >= date('now', '-1 day') AND datetime(e.start_at) >= datetime('now') AND ${BIO} AND ${neverAsked}
            LIMIT ?1)
         UNION ALL SELECT * FROM (SELECT a.id, a.bio_short, NULL FROM attendees a WHERE ${BIO} AND ${neverAsked} LIMIT ?1)
         UNION ALL SELECT * FROM (SELECT a.id, a.bio_short, c.input_hash
             FROM ${pass.table} c CROSS JOIN attendees a ON a.id = c.attendee_id
            WHERE ${BIO} ORDER BY c.${pass.stamp} ASC LIMIT ?1))
       LIMIT ?1`,
    )
    .all(BIO_PASS_SCAN);
  type Picked = { id: string; bio_short: string; input_hash: string | null };
  const rows = [...new Map<string, Picked>(picked.map((r: Picked) => [r.id, r])).values()];
  const owed: { id: string; request: Q; hash: string }[] = [];
  for (const r of rows) {
    const request = pass.build(r.bio_short);
    const hash = await tagInputHash(request);
    if (hash !== r.input_hash) owed.push({ id: r.id, request, hash });
  }
  const batch = owed.slice(0, limit);
  const answered: { id: string; hash: string; prediction: P }[] = [];
  const failed: Record<string, number> = {};
  for (let i = 0; i < batch.length; i += BIO_PASS_WIDTH) {
    const slice = batch.slice(i, i + BIO_PASS_WIDTH);
    const results = await Promise.all(slice.map((o) => pass.ask(o.request)));
    results.forEach((r, j) => {
      if ("error" in r) failed[r.error] = (failed[r.error] || 0) + 1;
      else answered.push({ id: slice[j].id, hash: slice[j].hash, prediction: r.prediction });
    });
  }
  // `remaining` is bounded by the scan window, as in tagEvents.
  return { scanned: rows.length, asked: batch.length, answered, failed, remaining: owed.length - answered.length };
}

export async function extractCompanies(d, env, limit) {
  if (!env?.AI) return { skipped: "no AI binding" };
  await d.raw.batch([ATTENDEE_COMPANIES_DDL, ATTENDEE_COMPANIES_STAMP_DDL, ATTENDEE_BIO_INDEX_DDL].map((sql) => d.raw.prepare(sql)));
  const r = await askOwedBios(d, limit, {
    table: "attendee_companies",
    stamp: "extracted_at",
    build: buildCompanyRequest,
    ask: (q) => askClairic(q, env),
  });
  const S = r.answered.map(({ id, hash, prediction: p }) =>
    d.stmt(
      `INSERT INTO attendee_companies (attendee_id, company, p_null, confidence, model, input_hash, extracted_at)
       VALUES (?,?,?,?,?,?,datetime('now'))
       ON CONFLICT(attendee_id) DO UPDATE SET company=excluded.company, p_null=excluded.p_null, confidence=excluded.confidence,
         model=excluded.model, input_hash=excluded.input_hash, extracted_at=excluded.extracted_at`,
      id,
      p.guess,
      p.pNull,
      p.confidence,
      COMPANY_MODEL,
      hash,
    ),
  );
  if (S.length) await d.batch(S);
  // `named` is how many answers the roster will show.
  const named = r.answered.filter(({ prediction: p }) => p.pNull <= COMPANY_MAX_P_NULL && p.guess).length;
  return { scanned: r.scanned, asked: r.asked, extracted: S.length, named, failed: r.failed, remaining: r.remaining };
}

export async function classifyRoles(d, env, limit) {
  if (!env?.AI) return { skipped: "no AI binding" };
  await d.raw.batch([ATTENDEE_ROLES_DDL, ATTENDEE_ROLES_STAMP_DDL, ATTENDEE_BIO_INDEX_DDL].map((sql) => d.raw.prepare(sql)));
  const r = await askOwedBios(d, limit, {
    table: "attendee_roles",
    stamp: "classified_at",
    build: buildRoleRequest,
    ask: (q) => askRole(q, env),
  });
  const S = r.answered.map(({ id, hash, prediction: p }) =>
    d.stmt(
      `INSERT INTO attendee_roles (attendee_id, role, confidence, probabilities, model, input_hash, classified_at)
       VALUES (?,?,?,?,?,?,datetime('now'))
       ON CONFLICT(attendee_id) DO UPDATE SET role=excluded.role, confidence=excluded.confidence, probabilities=excluded.probabilities,
         model=excluded.model, input_hash=excluded.input_hash, classified_at=excluded.classified_at`,
      id,
      p.role,
      p.confidence,
      JSON.stringify(p.probabilities),
      ROLE_MODEL,
      hash,
    ),
  );
  if (S.length) await d.batch(S);
  // `stated` is how many bios came back with a kind of work, which is what
  // moves a person in the ranking.
  const stated = r.answered.filter(({ prediction: p }) => p.role !== "not_stated").length;
  return { scanned: r.scanned, asked: r.asked, classified: S.length, stated, failed: r.failed, remaining: r.remaining };
}

// secret-gated: POST /serendipity/companies[?n=40] and /serendipity/roles[?n=40],
// secret in x-sync-key. Reached from the cron by self-dispatch, like /tag, so
// each pass gets its own subrequest ceiling.
async function handleBioPass(request, env, d, run: (d, env, limit: number) => Promise<object>) {
  const refused = adminRefusal(request, env);
  if (refused) return refused;
  const n = parseInt(new URL(request.url).searchParams.get("n") || "", 10);
  const limit = Math.min(BIO_PASS_MAX, Math.max(1, Number.isFinite(n) ? n : BIO_PASS_DEFAULT));
  const r = await run(d, env, limit);
  return jsonResponse({ ok: !("skipped" in r), ...r });
}

// Only MCP needs the stored tags. A database where event_tags does not exist
// yet degrades to "no tags" here instead of failing every read of the pool.
async function queryEventTags(d) {
  try {
    const rows = await d.prepare(`SELECT event_id, topic, topic_confidence, format, format_confidence FROM event_tags`).all();
    return new Map(rows.map((r) => [r.event_id, r]));
  } catch {
    return new Map();
  }
}

async function queryEventTag(d, id) {
  try {
    return await d.prepare(`SELECT topic, topic_confidence, format, format_confidence FROM event_tags WHERE event_id = ?`).get(id);
  } catch {
    return null;
  }
}

/** The public shape of a stored tag. A label under TAG_MIN_CONFIDENCE is still
 *  shown, with its confidence, but it does not satisfy a filter. */
function mcpTags(t) {
  if (!t) return null;
  return {
    topic: t.topic,
    topic_confidence: Math.round(Number(t.topic_confidence) * 100) / 100,
    format: t.format,
    format_confidence: Math.round(Number(t.format_confidence) * 100) / 100,
  };
}

// The one gate for every secret-gated trigger (sync, sync-descriptions, enrich,
// tag). It reads the secret from the x-sync-key HEADER first, because the cron
// dispatches to /enrich and /tag over the wire and a secret in a query string
// lands in request logs; ?key= still works for a manual call.
export function adminRefusal(request, env): Response | null {
  const supplied = request.headers.get("x-sync-key") || new URL(request.url).searchParams.get("key");
  return env && secretMatches(supplied, env.SYNC_SECRET) ? null : new Response("forbidden", { status: 403 });
}

// secret-gated trigger: POST /serendipity/sync?key=SECRET[&event=<id>]
async function handleSync(request, env, d) {
  const url = new URL(request.url);
  const refused = adminRefusal(request, env);
  if (refused) return refused;
  const sets = await d.prepare("SELECT user_key, cookies_json, label FROM user_cookies WHERE enabled = 1").all();
  const eventId = url.searchParams.get("event");
  const out: any[] = [];
  // A manual sync owns its whole invocation, so it gets the cap less headroom
  // rather than the sweep's share. Bounded all the same: an admin refresh of a
  // 5,000-person roster would otherwise hit the same ceiling the cron did, and
  // the marker it leaves behind lets the next tick resume where this stopped.
  // The headroom is a RESERVE because an invocation that spends its last
  // subrequest has none left to write down what it did, and both outages
  // lib/budget.ts exists for ended on exactly that call.
  const budget = createBudget(SUBREQUEST_CAP_FREE, { reserve: CRON_BUDGET_HEADROOM });
  for (const s of sets) {
    if (eventId) out.push({ label: s.label, event: eventId, ...(await syncGuests(d, eventId, s.user_key, s.cookies_json, budget)) });
    else out.push({ label: s.label, ...(await syncEvents(d, s.user_key, s.cookies_json)) });
  }
  return jsonResponse({ ok: true, results: out });
}

// ── cron: the recurring tick that keeps the pool honest ─────────────────────
// Without a recurring sync the pool refreshes only when someone re-pastes
// cookies, so production data froze at the last paste (measured 2026-07-30:
// last sync 07-11, 8 future events left, 0 "going") while the stored session
// idled toward Luma's few-weeks expiry. This tick (SYNC_SCHEDULE, wired in
// src/worker/index.ts scheduled()) re-syncs every enabled feed, refills guest
// lists for the next upcoming events, and backfills a few descriptions. It is
// also what keeps the stored session warm, and every request routes through
// cookieJar, so a rotation Luma issues mid-run lands back in D1 instead of on
// the floor.
//
// Budgeted in SUBREQUESTS: the feed pass is ≤10 fetches plus chunked D1
// batches per contributor, the upcoming sweep ≤4 events, the historical
// backfill ≤4 events, and descriptions ≤10 fetches. Failures stay per-arm: one
// restricted guest list is timestamped and the sweep advances instead of
// starving behind the same unreadable event forever.
const CRON_UPCOMING_GUEST_EVENTS = 4;
const CRON_PAST_GUEST_EVENTS = SERENDIPITY_SYNC_LIMITS.pastGuestEvents;
const CRON_DESC_LIMIT = 10;
// Workers Free allows 50 subrequests per invocation (gotcha 36). Production
// showed on 2026-10-14 that D1 calls don't count toward it, and this budget
// still reserves room for them: overcounting costs a deferred page, while
// undercounting is the outage. The two passes bracketing the roster sweep are
// already bounded -- syncEvents spends futurePages + pastPages per enabled
// cookie set, and syncDescriptions spends at most CRON_DESC_LIMIT -- so the
// sweep, the one unbounded pass, gets what those cannot claim, less headroom.
// Reserved rather than measured, because syncEvents runs first and reports no
// spend, and guessing low costs a deferred page while guessing high costs the
// whole tail of the tick. The cap is a documented plan limit rather than
// something the runtime reports: the error names no number, so re-measure this
// against the account's plan before tuning it.
// The ceiling itself is lib/budget.ts's SUBREQUEST_CAP_FREE, imported rather
// than restated; contract-the-subrequest-budget fails if this file re-declares it.
// Ten: the D1 batches, the four self-dispatches (enrich, tag, companies,
// roles) at one subrequest each, and the sync-health record's one write.
const CRON_BUDGET_HEADROOM = 10;
export function guestSweepBudget(setCount, cap = SUBREQUEST_CAP_FREE) {
  const perSet = SERENDIPITY_SYNC_LIMITS.futurePages + SERENDIPITY_SYNC_LIMITS.pastPages;
  return Math.max(0, cap - setCount * perSet - CRON_DESC_LIMIT - CRON_BUDGET_HEADROOM);
}
// Enrichment CANNOT ride this invocation. syncEvents plus the roster sweep
// already budget the 50 subrequests, and one attendee costs up to 4 ops, so even
// a batch of 6 would push the tick over and starve the roster -- which is the
// half that matters more. A self-dispatch spends ONE subrequest here and runs
// the batch in a FRESH invocation with its own ceiling. Same shape /lens uses to
// self-scan, and it costs no cron trigger, which matters because Workers Free
// caps an account at five and all five are spent (since 2026-10-14).
//
// The dispatch MUST go through the loopback binding (ctx.exports.default, which
// index.ts hands in), never the global fetch. /serendipity* is a ROUTE, and
// Cloudflare's docs say a route cannot be the target of a same-zone fetch(): the
// request skips the Worker and goes to the zone's origin, which this zone does
// not have. Production measured it: from 2026-10-02 to 10-14 all 55 tag POSTs
// answered 522 (zone analytics, requestSource edgeWorkerFetch), so no tick ever
// tagged anything. A loopback call is still one subrequest here and a fresh
// invocation there. With no loopback the dispatch skips rather than send a
// request that cannot arrive.
//
// The secret rides a header rather than the query string so it stays out of
// request logs. Failure is reported and never thrown: enrichment is the
// lower-priority half and must not redden a tick whose sweep succeeded.
// Declaring what this actually READS rather than `typeof fetch`: the full type
// drags in `preconnect`, which no caller here implements and no test should
// have to stub. The narrow shape is also the honest contract.
export type EnrichFetch = (url: string, init?: any) => Promise<{ ok: boolean; status?: number; json: () => Promise<any> }>;

export async function dispatchEnrich(env, fetchImpl: EnrichFetch | null) {
  if (!env || !env.SYNC_SECRET) return { skipped: "no SYNC_SECRET" };
  // DORMANT ON PURPOSE, owner call 2026-09-30. Production has never had
  // EXA_API_KEY, so every tick lands here and enrichment has produced nothing.
  // The owner chose to keep the path wired and switched off, over setting the
  // key or deleting the code. That makes this skip the expected production
  // state: an audit that reads it as a dropped fix should stop here. To turn it
  // on, set the secret (`bun run wrangler:site versions secret put
  // EXA_API_KEY`), declare it in cloudflare.config.ts, and deploy.
  if (!env.EXA_API_KEY) return { skipped: "EXA_API_KEY not set" };
  if (!fetchImpl) return { skipped: "no loopback binding" };
  const base = asText(env.HOST_PUBLIC_URL) ?? "https://aadhar.sh";
  const limit = enrichBatchLimit(env.ENRICH_CRON_BATCH);
  try {
    const res = await fetchImpl(`${base}/serendipity/enrich?upcoming=1&limit=${limit}`, {
      method: "POST",
      headers: { "x-sync-key": env.SYNC_SECRET },
    });
    if (!res.ok) return { error: `enrich ${res.status}` };
    const body = await res.json();
    const rows = Array.isArray(body && body.enriched) ? body.enriched : [];
    // Count outcomes rather than echo profiles: this goes on the cron log line,
    // and "0 attempted" for several ticks running is the number worth seeing.
    const by = {};
    for (const r of rows) by[r.outcome || "unknown"] = (by[r.outcome || "unknown"] || 0) + 1;
    return { attempted: rows.length, outcomes: by };
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) };
  }
}

// The tag pass rides the same door for the same reason: up to TAG_MAX Clef calls
// plus the scan and the write would not fit beside the roster sweep, and in its
// own invocation they fit with room to spare. One subrequest here, covered by
// CRON_BUDGET_HEADROOM. Reported, never thrown, like enrichment: a tick whose
// sweep succeeded must not go red because tagging could not run.
export async function dispatchTag(env, fetchImpl: EnrichFetch | null) {
  if (!env || !env.SYNC_SECRET) return { skipped: "no SYNC_SECRET" };
  if (!env.AI) return { skipped: "no AI binding" };
  if (!fetchImpl) return { skipped: "no loopback binding" };
  const base = asText(env.HOST_PUBLIC_URL) ?? "https://aadhar.sh";
  try {
    const res = await fetchImpl(`${base}/serendipity/tag`, {
      method: "POST",
      headers: { "x-sync-key": env.SYNC_SECRET },
    });
    if (!res.ok) return { error: `tag ${res.status}` };
    const body = await res.json();
    // The handler can skip too (tagEvents with no AI binding in ITS env), and a
    // skip read as four nulls looks like a pass that found nothing to tag.
    const skipped = asText(body?.skipped);
    if (skipped) return { skipped };
    // Counts only, for the cron log line. `failed` is keyed by cause, so a
    // missing gateway or a spent allocation reads by its code rather than as zero tags.
    return { asked: body?.asked ?? null, tagged: body?.tagged ?? null, failed: body?.failed ?? null, remaining: body?.remaining ?? null };
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) };
  }
}

// The bio passes, through the same door for the same reasons as dispatchTag:
// one subrequest each here, and each pass in its own invocation. `named` and
// `stated` are each pass's count of answers the roster will use.
const BIO_PASS_COUNT = { companies: "named", roles: "stated" } as const;
export async function dispatchBioPass(env, fetchImpl: EnrichFetch | null, pass: keyof typeof BIO_PASS_COUNT) {
  if (!env || !env.SYNC_SECRET) return { skipped: "no SYNC_SECRET" };
  if (!env.AI) return { skipped: "no AI binding" };
  if (!fetchImpl) return { skipped: "no loopback binding" };
  const base = asText(env.HOST_PUBLIC_URL) ?? "https://aadhar.sh";
  try {
    const res = await fetchImpl(`${base}/serendipity/${pass}`, {
      method: "POST",
      headers: { "x-sync-key": env.SYNC_SECRET },
    });
    if (!res.ok) return { error: `${pass} ${res.status}` };
    const body = await res.json();
    const skipped = asText(body?.skipped);
    if (skipped) return { skipped };
    const count = BIO_PASS_COUNT[pass];
    return { asked: body?.asked ?? null, [count]: body?.[count] ?? null, failed: body?.failed ?? null, remaining: body?.remaining ?? null };
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) };
  }
}

export async function selectCronGuestEvents(D) {
  // The two slices share only the clock and cannot affect each other. Keep their
  // independent caps and ordering, but send both prepared reads in one D1 batch
  // so the cron pays one binding call and one latency window rather than two.
  // datetime() normalizes the mixed start_at formats in this table (ISO-with-T
  // from Luma, space-separated from SQLite) — a bare string compare would sort
  // "…T16:00" after "… 21:00" and let same-day past events shadow real ones.
  const [soonResult, pastResult] = await D.batch([
    D.prepare(
      `SELECT id FROM events WHERE user_status = 'going' AND start_at IS NOT NULL AND datetime(start_at) >= datetime('now') ORDER BY datetime(start_at) ASC LIMIT ?`,
    ).bind(CRON_UPCOMING_GUEST_EVENTS),
    // Completed past rosters are immutable. Unattempted ones lead; restricted or
    // transient failures fall to the back and are retried oldest-attempt first
    // only after the sweep has made progress through the rest of the history.
    D.prepare(
      `SELECT e.id FROM events e
         LEFT JOIN settings gs ON gs.key = ? || e.id
        WHERE e.user_status = 'going' AND e.start_at IS NOT NULL
          AND datetime(e.start_at) < datetime('now')
          AND (gs.value IS NULL OR gs.value NOT LIKE 'ok:%')
        ORDER BY (gs.updated_at IS NULL) DESC, datetime(gs.updated_at) ASC, datetime(e.start_at) DESC
        LIMIT ?`,
    ).bind(GUEST_SYNC_KEY, CRON_PAST_GUEST_EVENTS),
  ]);
  const soon = soonResult.results || [];
  const past = pastResult.results || [];
  // Upcoming first, then past: `soon` is what someone is about to walk into and
  // a past roster is immutable backfill nobody reads under time pressure, so the
  // backfill takes the remainder and stops when the remainder is gone.
  return [...soon, ...past];
}

// ── sync health ──────────────────────────────────────────────────────────────
// Until 2026-09-30 a broken Luma sync and a quiet week looked identical: the
// tick wrote one log line, Workers Logs keeps three days of it, and the only
// span was the cron wrapper, which reads green whenever nothing throws. A Luma
// 401 never throws (syncEvents returns it), so a dead session was a green span
// four times a day. Three things close that:
//
//   1. `serendipity.sync`, a span carrying what the tick did and whether the
//      session still works, with every unknown number left off rather than 0.
//   2. A record of the last attempt and the last success in `settings`,
//      written on every run including one that throws, so the state outlives
//      the log retention window.
//   3. A line on the dashboard reading that record, flagged stale once the
//      last success is older than two ticks.

// The schedule this job runs on. cloudflare.config.ts declares the trigger and
// a contract test holds the two equal, since a Worker cannot read its own cron
// list at runtime and a stale threshold built on the wrong interval would cry
// wolf (or stay quiet) for the whole difference.
export const SYNC_SCHEDULE = "23 */6 * * *";

/** The gap between fires of a cron expression's hour field, in ms. */
export function scheduleIntervalMs(expr: string): number {
  const hour = String(expr).trim().split(/\s+/)[1] ?? "";
  const step = /^\*\/(\d+)$/.exec(hour);
  if (step) return Number(step[1]) * 3_600_000;
  if (hour === "*") return 3_600_000;
  return 24 * 3_600_000;
}

/** Twice the interval: one missed tick is a wobble, two is a broken sync. */
export const SYNC_STALE_MS = 2 * scheduleIntervalMs(SYNC_SCHEDULE);

export const SYNC_ATTEMPT_KEY = "serendipity_sync_last_attempt";
export const SYNC_OK_KEY = "serendipity_sync_last_ok";

/** What one tick did, in the shape both the span and the settings record use. */
export type SyncRecord = {
  at: string;
  ok: boolean;
  error?: string;
  // "ok" every set synced, "rejected" Luma answered 401/403 to a stored
  // session, "error" anything else failed, "none" no set was enabled.
  session: "ok" | "rejected" | "error" | "none";
  sets?: number;
  jar_written?: boolean;
  events_fetched?: number;
  events_new?: number;
  events_updated?: number;
  event_pages?: number;
  guest_events?: number;
  guests_synced?: number;
  guest_errors?: number;
  guest_partial?: number;
  guest_skipped?: number;
  fetches?: number;
  budget?: number;
  budget_exhausted?: boolean;
  descriptions_filled?: number;
  descriptions_remaining?: number;
  enrich?: string;
  tag?: string;
};

const SYNC_ERROR_MAX = 200;
const truncate = (m: string) => (m.length > SYNC_ERROR_MAX ? `${m.slice(0, SYNC_ERROR_MAX - 1)}…` : m);
const errorText = (err: unknown) => truncate(err instanceof Error ? err.message : String(err));
const sumOf = (rows: any[], key: string): number | undefined => {
  const vals = rows.map((r) => r?.[key]).filter((v) => Number.isFinite(v));
  return vals.length ? vals.reduce((a, b) => a + b, 0) : undefined;
};

// A dispatch result in a few words, for a span attribute and the record.
function dispatchText(r): string | undefined {
  if (!r) return undefined;
  if (r.skipped) return `skipped: ${r.skipped}`;
  if (r.error) return truncate(`error: ${r.error}`);
  if (Number.isFinite(r.attempted)) return `attempted ${r.attempted}`;
  if (Number.isFinite(r.tagged)) return `tagged ${r.tagged}`;
  return undefined;
}

/**
 * Fold one tick's working state into its record. Pure, so the ok and session
 * rules are testable without a D1.
 *
 * `ok` means the pool refreshed: at least one enabled set synced its events and
 * nothing threw. A restricted guest list or a failed description fetch leaves
 * it true, since those are per-event and already recorded per event.
 */
export function summarizeSync(input: { at: string; out: any; sets: number | null; budget: Budget | null; thrown: unknown; halt?: string }): SyncRecord {
  const { at, out, sets, budget, thrown, halt } = input;
  const events: any[] = out?.events ?? [];
  const failed = events.filter((e) => e.error);
  const synced = events.filter((e) => !e.error);
  const rejected = failed.some((e) => /^Luma (401|403)\b/.test(String(e.error)));
  let session: SyncRecord["session"];
  if (sets === 0) session = "none";
  else if (rejected) session = "rejected";
  else if (failed.length || thrown || sets === null) session = "error";
  else session = "ok";

  const fetched = sumOf(synced, "synced");
  const added = synced.length && synced.every((e) => Number.isFinite(e.new)) ? sumOf(synced, "new") : undefined;
  const guests: any[] = out?.guests ?? [];
  let error: string | undefined;
  if (thrown) error = errorText(thrown);
  else if (halt) error = halt;
  else if (failed.length) error = truncate(`${failed.length} of ${events.length} set(s) failed: ${failed[0].error}`);

  // A tick that never reached the roster pass says nothing about guests, so
  // those stay undefined rather than reading as a sweep that found nothing.
  const swept = budget !== null && !thrown && !halt;
  const desc = out?.descriptions;
  return {
    at,
    ok: !thrown && !halt && synced.length > 0,
    error,
    session,
    sets: sets ?? undefined,
    jar_written: events.length ? events.some((e) => e.jarWritten) : undefined,
    events_fetched: fetched,
    events_new: added,
    events_updated: fetched !== undefined && added !== undefined ? Math.max(0, fetched - added) : undefined,
    event_pages: sumOf(events, "pages"),
    guest_events: swept ? guests.length : undefined,
    guests_synced: swept
      ? (sumOf(
          guests.filter((g) => !g.error),
          "synced",
        ) ?? 0)
      : undefined,
    guest_errors: swept ? guests.filter((g) => g.error).length : undefined,
    guest_partial: swept ? guests.filter((g) => g.partial).length : undefined,
    guest_skipped: swept ? out.skipped.length : undefined,
    fetches: budget ? budget.spent : undefined,
    budget: budget ? budget.limit : undefined,
    budget_exhausted: budget ? budget.exhausted : undefined,
    descriptions_filled: desc && !desc.error ? desc.filled : undefined,
    descriptions_remaining: desc && !desc.error ? desc.remaining : undefined,
    enrich: dispatchText(out?.enrich),
    tag: dispatchText(out?.tag),
  };
}

/** The record as span attributes under `serendipity.`; undefined stays off the span. */
export function syncSpanAttrs(r: SyncRecord): SpanAttrs<"serendipity.sync"> {
  const attrs: SpanAttrs<"serendipity.sync"> = {};
  for (const [k, v] of Object.entries(r)) {
    if (k !== "at") attrs[`serendipity.${k}`] = v;
  }
  return attrs;
}

// Both keys in ONE batch, so the record costs one subrequest. The success key is
// written only on success, which is what lets the dashboard tell "the last run
// failed" from "nothing has worked for two days".
async function writeSyncRecord(d, r: SyncRecord) {
  const upsert = `INSERT INTO settings (key,value,updated_at) VALUES (?,?,datetime('now'))
     ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=datetime('now')`;
  const value = JSON.stringify(r);
  const S = [d.stmt(upsert, SYNC_ATTEMPT_KEY, value)];
  if (r.ok) S.push(d.stmt(upsert, SYNC_OK_KEY, value));
  await d.batch(S);
}

/** Both records, or nulls. Unparseable JSON reads as missing. */
export async function readSyncHealth(d): Promise<{ attempt: SyncRecord | null; lastOk: SyncRecord | null }> {
  const rows = await d.prepare(`SELECT key, value FROM settings WHERE key IN (?, ?)`).all(SYNC_ATTEMPT_KEY, SYNC_OK_KEY);
  const parse = (key: string): SyncRecord | null => {
    const row = rows.find((x) => x.key === key);
    if (!row) return null;
    try {
      const rec = asRecord(JSON.parse(row.value));
      return rec && asText(rec.at) ? (rec as SyncRecord) : null;
    } catch {
      return null;
    }
  };
  return { attempt: parse(SYNC_ATTEMPT_KEY), lastOk: parse(SYNC_OK_KEY) };
}

function agoText(ms: number): string {
  const min = Math.max(0, Math.floor(ms / 60_000));
  if (min < 1) return "just now";
  if (min < 60) return `${min} min ago`;
  const h = Math.floor(min / 60);
  if (h < 48) return `${h}h ago`;
  return `${Math.floor(h / 24)}d ago`;
}

// The public reason, never the raw message: a Luma error carries 200 bytes of
// its response body, which belongs in the record and the span and not on a page.
function publicSyncError(r: SyncRecord): string {
  if (r.session === "rejected") return "Luma refused the stored session";
  if (r.session === "none") return "no contributor feed is enabled";
  return "the sync failed";
}

/**
 * The dashboard's sync line. `data-sync` is ok, error, stale or none, so the
 * state is one attribute for anything reading the island. Stale wins over a
 * single failed tick, because stale is the state that needs a person.
 */
export function syncHealthLine(h: { attempt: SyncRecord | null; lastOk: SyncRecord | null }, now = Date.now()): string {
  const { attempt, lastOk } = h;
  if (!attempt) return `<span class="sd-sync" data-sync="none">No Luma sync recorded yet.</span>`;
  const attemptAt = Date.parse(attempt.at);
  const okAt = lastOk ? Date.parse(lastOk.at) : NaN;
  const stale = !Number.isFinite(okAt) || now - okAt > SYNC_STALE_MS;
  const when = Number.isFinite(attemptAt) ? agoText(now - attemptAt) : "at an unknown time";
  const n = attempt.events_fetched;
  const count = Number.isFinite(n) ? `, ${n} event${n === 1 ? "" : "s"}` : "";
  const result = attempt.ok ? `ok${count}` : `error (${publicSyncError(attempt)})`;
  let tail = "";
  if (stale) {
    tail = Number.isFinite(okAt) ? ` <b>Stale:</b> the last good sync was ${esc(agoText(now - okAt))}.` : ` <b>Stale:</b> no sync has succeeded yet.`;
  }
  const state = stale ? "stale" : attempt.ok ? "ok" : "error";
  return `<span class="sd-sync" data-sync="${state}">Last Luma sync ${esc(when)}: ${esc(result)}.${tail}</span>`;
}

// The whole tick runs inside `serendipity.sync` and returns its record. Every
// early exit sets `halt` instead of returning, so the record and the span are
// written on each path, and a throw is caught only to be recorded and rethrown.
export async function cronSerendipity(env, selfFetch: EnrichFetch | null = null) {
  return span("serendipity.sync", async (s) => {
    const d = db(env);
    const at = new Date().toISOString();
    // `descriptions`, `enrich`, `tag`, `companies` and `roles` are filled after the
    // roster loop, so all five are declared here rather than bolted on: an object literal's shape is
    // fixed at the literal in TypeScript, and this is the log line's whole schema.
    const out: {
      events: any[];
      guests: any[];
      skipped: any[];
      descriptions: any;
      enrich?: any;
      tag?: any;
      companies?: any;
      roles?: any;
    } = { events: [], guests: [], skipped: [], descriptions: null };
    let sets: number | null = null;
    let budget: Budget | null = null;
    let halt: string | undefined;
    let thrown: unknown = null;
    try {
      const enabled = await d.prepare("SELECT user_key, cookies_json, label FROM user_cookies WHERE enabled = 1").all();
      sets = enabled.length;
      if (!enabled.length) {
        halt = "no enabled cookie sets";
        console.log(JSON.stringify({ cron: "serendipity", skipped: halt }));
      } else {
        // One budget for the whole sweep, so no single roster can spend the tick.
        const sweep = createBudget(guestSweepBudget(enabled.length));
        for (const c of enabled) out.events.push({ label: c.label, ...(await syncEvents(d, c.user_key, c.cookies_json)) });
        // Re-read the sets before the guest pass: if syncEvents absorbed a rotation,
        // the pass after it must send what Luma just issued, never the old snapshot.
        const fresh = await d.prepare("SELECT user_key, cookies_json, label FROM user_cookies WHERE enabled = 1").all();
        if (!fresh.length) halt = "cookie sets were disabled mid-sync";
        else {
          budget = sweep;
          for (const ev of await selectCronGuestEvents(d.raw)) {
            if (sweep.left <= 0) {
              out.skipped.push(ev.id);
              continue;
            }
            // first set that can read this list wins; with one contributor that is one
            // try, and a restricted list falls through to the next set rather than dying.
            let r: { error?: string; synced?: number; skipped?: string } = { error: "no readable cookie set" };
            for (const c of fresh) {
              r = await syncGuests(d, ev.id, c.user_key, c.cookies_json, sweep);
              if (!r.error) break;
            }
            if (r.skipped) out.skipped.push(ev.id);
            else out.guests.push({ event: ev.id, ...r });
          }
          out.descriptions = await syncDescriptions(d, fresh[0].user_key, fresh[0].cookies_json, CRON_DESC_LIMIT);
          // last, and each in its own invocation: see dispatchEnrich and dispatchTag.
          out.enrich = await dispatchEnrich(env, selfFetch);
          // after descriptions on purpose: an event is only owed a tag once its
          // description has been attempted, so this tick's backfill is taggable now.
          out.tag = await dispatchTag(env, selfFetch);
          // after the roster sweep, so this tick's new guests are already in the pool.
          out.companies = await dispatchBioPass(env, selfFetch, "companies");
          out.roles = await dispatchBioPass(env, selfFetch, "roles");
          // fetches + budget_exhausted are the two numbers that were missing while the
          // sweep was silently overspending. An exhausted budget is normal on a tick
          // holding a large roster; it is a problem only when it never clears.
          console.log(
            JSON.stringify({
              cron: "serendipity",
              ...out,
              fetches: sweep.spent,
              budget_exhausted: sweep.exhausted,
              budget_overrun: sweep.overrun,
            }),
          );
        }
      }
    } catch (err) {
      thrown = err;
    }
    const record = summarizeSync({ at, out, sets, budget, thrown, halt });
    setAttributes(s, syncSpanAttrs(record));
    if (budget) recordBudget(s, budget);
    // A failure to WRITE is logged and never replaces the error that got here.
    try {
      await writeSyncRecord(d, record);
    } catch (err) {
      console.log(JSON.stringify({ cron: "serendipity", record_write_failed: errorText(err) }));
    }
    // oxlint-disable-next-line typescript/only-throw-error -- rethrows what the catch above caught, unchanged, so the cron's error keeps its own stack
    if (thrown) throw thrown;
    return record;
  });
}

// ════════════════════════════════════════════════════════════════════════════
// Exa enrichment, ported from the Next app's lib/enrich.ts (Exa path only).
// Web-grounded, cited, never fabricates. name (+ any signal) → {company, role,
// location, bio, linkedin_url, work_history}. Stealth companies get a second
// neural drill.
// ════════════════════════════════════════════════════════════════════════════
const EXA = "https://api.exa.ai";
const SUMMARY_PROMPT = `Two parts. Output them in this exact order:

PART 1 — Bio (2-3 plain English sentences describing who this person is professionally, what they're working on now, and what they're known for. No bullet points, no key-value pairs, no markdown).

PART 2 — Then below, in this exact format on separate lines (use "unknown" when missing):
ROLE: <current job title>
COMPANY: <current company>
LOCATION: <city, region, country>
PAST: <up to 3 past roles, formatted as "Title at Company", comma-separated>`;
const STEALTH_PROMPT = `This person is reportedly building a stealth startup. Return EXACTLY these lines (use "unknown" if unsupported):
Domain: <one of: crypto, AI, biotech, devtools, consumer, fintech, climate, robotics, defense, hardware, social, other>
Thesis: <one short phrase — what problem or wedge, max 12 words>
Signal: <one direct quote from the text, max 25 words>`;
const GARBAGE = new Set([
  "in",
  "at",
  "of",
  "on",
  "the",
  "a",
  "an",
  "is",
  "and",
  "linkedin",
  "linkedin profile",
  "linkedin.com",
  "see profile",
  "profile",
  "n/a",
  "none",
  "unknown",
  "tbd",
]);
const cleanVal = (raw) => {
  if (!raw) return null;
  const s = raw
    .replace(/^[\s\-•*]+/, "")
    .replace(/^["']|["']$/g, "")
    .trim();
  if (!s || s.length < 3 || /^(unknown|n\/?a|none)$/i.test(s) || GARBAGE.has(s.toLowerCase())) return null;
  return s;
};
const fieldLine = (k: string) => new RegExp(`^\\s*${k}\\s*:\\s*(.+)$`, "im");
const STRUCTURED_KV = /^\s*(?:ROLE|COMPANY|LOCATION|PAST|BIO)\s*:/im;
const STRUCTURED_LINE = { ROLE: fieldLine("ROLE"), COMPANY: fieldLine("COMPANY"), LOCATION: fieldLine("LOCATION"), PAST: fieldLine("PAST") };
const STEALTH_LINE = { Domain: fieldLine("Domain"), Thesis: fieldLine("Thesis"), Signal: fieldLine("Signal") };
function parseStructured(text) {
  if (!text) return { role: null, company: null, location: null, bio: null, work_history: [] };
  const m = STRUCTURED_KV.exec(text);
  const proseEnd = m ? m.index : text.length;
  let bio =
    text
      .slice(0, proseEnd)
      .replace(/^\s*PART\s*1\b[\s:.—-]*(?:Bio\b[\s:.—-]*)?/i, "") // drop "PART 1 [— Bio:]" lead-in
      .replace(/\bPART\s*2\b[\s:.—-]*$/i, "") // drop trailing "PART 2"
      .replace(/^\s*(?:Bio|Summary)\s*:\s*/im, "")
      .replace(/\s+/g, " ")
      .trim() || null;
  const kv = m ? text.slice(proseEnd) : "";
  const line = (k: keyof typeof STRUCTURED_LINE) => {
    const lm = kv.match(STRUCTURED_LINE[k]);
    return cleanVal(lm?.[1]);
  };
  const role = line("ROLE"),
    company = line("COMPANY"),
    location = line("LOCATION"),
    past = line("PAST");
  const work: any[] = [];
  if (role || company) work.push({ title: role, company_name: company, current: true });
  if (past)
    for (const c of past.split(/\s*,\s*/).slice(0, 3)) {
      const [t, co] = c.split(/\s+at\s+/i).map(cleanVal);
      if (t || co) work.push({ title: t ?? null, company_name: co ?? null });
    }
  return { role, company, location, bio, work_history: work };
}
function parseStealth(text) {
  if (!text) return { domain: null, thesis: null, signal: null };
  const line = (k: keyof typeof STEALTH_LINE) => {
    const m = text.match(STEALTH_LINE[k]);
    if (!m) return null;
    const v = m[1].replace(/^["']|["']$/g, "").trim();
    return !v || /^unknown$/i.test(v) || /^n\/?a$/i.test(v) ? null : v;
  };
  return { domain: line("Domain"), thesis: line("Thesis"), signal: line("Signal") };
}
const isStealth = (c) => !!c && (/\bstealth\b/i.test(c) || /^(undisclosed|confidential|tbd)$/i.test(c.trim()));
async function exaPost(key, path, body) {
  const res = await fetch(`${EXA}${path}`, { method: "POST", headers: { "Content-Type": "application/json", "x-api-key": key }, body: JSON.stringify(body) });
  if (!res.ok) throw new Error(`Exa ${res.status}: ${(await res.text().catch(() => "")).slice(0, 200)}`);
  // Parsed HERE rather than at each of the four call sites, which is what
  // lib/parse.ts's header asks for: one place asks whether Exa sent an object,
  // and every reader downstream branches on a value it can trust. A non-object
  // body reaches them as `{}` and its `.results` as undefined, which every
  // caller already handles with `?? []`.
  return asRecord(await res.json()) ?? {};
}
const pickLinkedIn = (results) => results?.find((r) => r.url?.includes("linkedin.com/in/")) ?? null;
async function drillStealth(key, attendee, knownLinkedIn) {
  const seed = knownLinkedIn ? `${attendee.name} (${knownLinkedIn})` : attendee.name;
  const q = `${seed}${attendee.bio_short ? " " + attendee.bio_short : ""} building stealth startup — what are they working on, recent posts, tweets, interviews`;
  try {
    const data = await exaPost(key, "/search", {
      query: q,
      type: "neural",
      numResults: 5,
      startPublishedDate: new Date(Date.now() - 365 * 864e5).toISOString(),
      contents: { text: { maxCharacters: 3000 }, summary: { query: STEALTH_PROMPT } },
    });
    const ranked = asList(data.results)
      .flatMap((raw) => {
        const r = asRecord(raw);
        return r ? [{ r, p: parseStealth(asText(r.summary)) }] : [];
      })
      .filter(({ p }) => p.domain || p.thesis || p.signal)
      .sort(
        (a, b) => (b.p.domain ? 1 : 0) + (b.p.thesis ? 2 : 0) + (b.p.signal ? 2 : 0) - ((a.p.domain ? 1 : 0) + (a.p.thesis ? 2 : 0) + (a.p.signal ? 2 : 0)),
      );
    const top = ranked[0];
    return top
      ? {
          ...top.p,
          sources: ranked.slice(0, 3).flatMap(({ r }) => {
            const url = asText(r.url);
            return url ? [url] : [];
          }),
        }
      : null;
  } catch {
    return null;
  }
}
// enrich one attendee via Exa, store into enrichments. Returns {outcome, profile?}.
async function enrichViaExa(d, key, attendee, force) {
  if (!key) return { outcome: "not_found", error: "EXA_NOT_CONFIGURED" };
  if (!force) {
    const ex = await d.prepare("SELECT source FROM enrichments WHERE attendee_id = ?").get(attendee.id);
    if (ex && ex.source === "exa") return { outcome: "already_enriched" };
  }
  let linkedinUrl = null;
  if (attendee.linkedin_handle)
    linkedinUrl = attendee.linkedin_handle.startsWith("http")
      ? attendee.linkedin_handle
      : `https://www.linkedin.com${attendee.linkedin_handle.startsWith("/") ? "" : "/in/"}${attendee.linkedin_handle}`;
  const query = `${attendee.name}${attendee.bio_short ? " " + attendee.bio_short : ""}`;
  let text = null,
    summary = null;
  try {
    if (linkedinUrl) {
      const data = await exaPost(key, "/contents", { urls: [linkedinUrl], text: { maxCharacters: 4000 }, summary: { query: SUMMARY_PROMPT } });
      const hit = data.results?.[0];
      text = hit?.text ?? null;
      summary = hit?.summary ?? null;
    } else {
      const data = await exaPost(key, "/search", {
        query,
        type: "neural",
        numResults: 3,
        category: "linkedin profile",
        contents: { text: { maxCharacters: 4000 }, summary: { query: SUMMARY_PROMPT } },
      });
      const hit = pickLinkedIn(data.results);
      if (hit) {
        linkedinUrl = hit.url;
        text = hit.text ?? null;
        summary = hit.summary ?? null;
      }
    }
  } catch (err) {
    return { outcome: "not_found", error: err instanceof Error ? err.message : String(err) };
  }

  const p = parseStructured(summary ?? text);
  const freeform = (summary ?? text ?? "").replace(/\s+/g, " ").trim();
  let company = p.company,
    bio = p.bio ?? (freeform ? freeform.slice(0, 600) : null);
  let stealth: (ReturnType<typeof parseStealth> & { sources?: string[] }) | null = null;
  if (isStealth(company)) {
    stealth = await drillStealth(key, attendee, linkedinUrl);
    if (stealth && (stealth.domain || stealth.thesis)) {
      const flavor = [stealth.domain, stealth.thesis].filter(Boolean).join(" · ");
      company = company ? `${company} (${flavor})` : `Stealth (${flavor})`;
      bio = `[stealth signal] ${flavor}${stealth.signal ? ` — "${stealth.signal}"` : ""}${p.bio ? " · " + p.bio : ""}`;
    }
  }
  const found = !!(linkedinUrl || p.role || company || bio);
  await d
    .prepare(
      `INSERT INTO enrichments (attendee_id,linkedin_url,company,role,bio,location,work_history,education,emails,phone_numbers,source,raw_json,enriched_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,datetime('now'))
    ON CONFLICT(attendee_id) DO UPDATE SET linkedin_url=excluded.linkedin_url,company=excluded.company,role=excluded.role,bio=excluded.bio,
      location=excluded.location,work_history=excluded.work_history,source=excluded.source,raw_json=excluded.raw_json,enriched_at=datetime('now')`,
    )
    .run(
      attendee.id,
      linkedinUrl,
      company,
      p.role,
      bio,
      p.location,
      JSON.stringify(p.work_history),
      "[]",
      "[]",
      "[]",
      "exa",
      JSON.stringify({ summary, stealth }).slice(0, 4000),
    );
  return { outcome: found ? "success" : "not_found", profile: { company, role: p.role, location: p.location, linkedin_url: linkedinUrl, bio } };
}

// ── Parallel (parallel.ai) enrichment — the optional second provider ────────
// Synchronous Search API: POST /v1beta/search → ranked web excerpts. Unlike Exa
// (whose summary feature returns a structured ROLE/COMPANY block we parse), this
// returns raw excerpts, so role/company are best-effort regex'd out of a "<Title>
// at <Company>" pattern. Good enough to A/B against Exa; if Parallel wins the
// eval, the structured upgrade is its Task API (server-side output schema).
async function parallelSearch(key, objective, queries) {
  const r = await fetch("https://api.parallel.ai/v1beta/search", {
    method: "POST",
    headers: { "content-type": "application/json", "x-api-key": key, "parallel-beta": "search-extract-2025-10-10" },
    body: JSON.stringify({ objective, search_queries: queries, max_results: 5, max_chars_per_result: 1500 }),
  });
  if (!r.ok) throw new Error(`Parallel ${r.status}: ${(await r.text().catch(() => "")).slice(0, 160)}`);
  // Parsed at the boundary, same as exaPost above.
  return asRecord(await r.json()) ?? {};
}
function guessRoleCompany(text) {
  if (!text) return { role: null, company: null };
  const m = text.match(
    /\b([A-Z][A-Za-z0-9/&+. -]{2,40}?(?:Engineer|Developer|Founder|Co-?founder|CEO|CTO|COO|CFO|CPO|President|VP|Director|Head|Manager|Lead|Designer|Researcher|Scientist|Partner|Investor|Analyst|Officer))\s+(?:at|@|,|\bof\b)\s+([A-Z][A-Za-z0-9/&+.' -]{1,40})/,
  );
  return m ? { role: m[1].trim(), company: m[2].trim() } : { role: null, company: null };
}
async function enrichViaParallel(d, key, attendee, force) {
  if (!key) return { outcome: "not_found", error: "PARALLEL_NOT_CONFIGURED" };
  if (!force) {
    const ex = await d.prepare("SELECT source FROM enrichments WHERE attendee_id = ?").get(attendee.id);
    if (ex && ex.source === "parallel") return { outcome: "already_enriched" };
  }
  const objective = `Identify the professional profile of ${attendee.name}${attendee.bio_short ? " (" + attendee.bio_short + ")" : ""}: current job title/role, current company or organization, and city/location. Prefer LinkedIn, company pages, and recent reputable sources.`;
  const queries = [
    `${attendee.name} LinkedIn`,
    `${attendee.name} ${attendee.bio_short || "role company"}`.trim(),
    `${attendee.name} founder OR engineer OR investor`,
  ];
  let results;
  try {
    results = (await parallelSearch(key, objective, queries)).results || [];
  } catch (err) {
    return { outcome: "not_found", error: err instanceof Error ? err.message : String(err) };
  }

  const linkedinUrl = (results.find((r) => /linkedin\.com\/in\//i.test(r.url || "")) || {}).url || null;
  const context = results
    .flatMap((r) => r.excerpts || [])
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
  const g = guessRoleCompany(context);
  const bio = context ? context.slice(0, 600) : null;
  const found = !!(linkedinUrl || g.role || g.company || bio);
  await d
    .prepare(
      `INSERT INTO enrichments (attendee_id,linkedin_url,company,role,bio,location,work_history,education,emails,phone_numbers,source,raw_json,enriched_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,datetime('now'))
    ON CONFLICT(attendee_id) DO UPDATE SET linkedin_url=excluded.linkedin_url,company=excluded.company,role=excluded.role,bio=excluded.bio,
      location=excluded.location,work_history=excluded.work_history,source=excluded.source,raw_json=excluded.raw_json,enriched_at=datetime('now')`,
    )
    .run(
      attendee.id,
      linkedinUrl,
      g.company,
      g.role,
      bio,
      null,
      "[]",
      "[]",
      "[]",
      "[]",
      "parallel",
      JSON.stringify({ objective, results: results.slice(0, 3) }).slice(0, 4000),
    );
  return { outcome: found ? "success" : "not_found", profile: { company: g.company, role: g.role, location: null, linkedin_url: linkedinUrl, bio } };
}

// secret-gated: POST /serendipity/enrich?key=SECRET&attendee=<id>  (single)
//                                         &event=<id>&limit=6      (bulk, un-enriched)
// provider=exa (default) | parallel — both optional; only the one whose API key
// is set will run. No agentcash / payment layer: each provider is a direct key.
const ENRICH_PROVIDERS = {
  exa: { keyEnv: "EXA_API_KEY", fn: enrichViaExa },
  parallel: { keyEnv: "PARALLEL_API_KEY", fn: enrichViaParallel },
};
// One attendee costs at most 4 ops: the already-enriched read, the Exa lookup,
// one more Exa call when the company reads as stealth, and the upsert. Counting
// every op against the 50-subrequest ceiling, the manual cap of 10 sits at ~41
// and the cron default of 6 at ~25. That overcounts, since production showed on
// 2026-10-14 that D1 calls don't count (gotcha 36).
const ENRICH_MAX = 10;
const ENRICH_CRON_BATCH = 6;
export function enrichBatchLimit(raw, fallback = ENRICH_CRON_BATCH, max = ENRICH_MAX) {
  const n = parseInt(asText(raw) ?? "", 10);
  return Math.min(Number.isFinite(n) && n > 0 ? n : fallback, max);
}

async function handleEnrich(request, env, d) {
  const url = new URL(request.url);
  const refused = adminRefusal(request, env);
  if (refused) return refused;
  const jerr = (msg, code) => jsonResponse({ error: msg }, code);
  const provider = (url.searchParams.get("provider") || "exa").toLowerCase();
  const P = ENRICH_PROVIDERS[provider];
  if (!P) return jerr(`unknown provider "${provider}" (use exa | parallel)`, 400);
  const key = env[P.keyEnv];
  if (!key) return jerr(`${P.keyEnv} not set — add it with: wrangler secret put ${P.keyEnv}`, 400);
  const COLS = "id, name, linkedin_handle, email, bio_short";
  let targets;
  const aid = url.searchParams.get("attendee"),
    eid = url.searchParams.get("event");
  if (aid) targets = await d.prepare(`SELECT ${COLS} FROM attendees WHERE id = ?`).all(aid);
  else if (eid) {
    const limit = enrichBatchLimit(url.searchParams.get("limit"));
    targets = await d
      .prepare(
        `SELECT a.id, a.name, a.linkedin_handle, a.email, a.bio_short
       FROM event_attendees ea JOIN attendees a ON a.id = ea.attendee_id
       LEFT JOIN enrichments en ON en.attendee_id = a.id
      WHERE ea.event_id = ? AND ea.is_host = 0 AND en.attendee_id IS NULL
      ORDER BY (SELECT COUNT(*) FROM event_attendees seen WHERE seen.attendee_id = a.id) DESC LIMIT ?`,
      )
      .all(eid, limit);
  } else if (url.searchParams.get("upcoming")) {
    // The whole pool was 16,839 attendees on 2026-08-22, against a paid
    // per-person API, and the question this data actually gets asked is "who is
    // going to X". So the automatic tier only looks at events still to come.
    //
    // SOONEST EVENT FIRST, then how often the person turns up across the pool.
    // The spec for this put frequency first; imminence beats it, because a
    // regular whose next event is in five weeks can wait and a stranger at
    // tonight's thing cannot.
    const limit = enrichBatchLimit(url.searchParams.get("limit"));
    targets = await d
      .prepare(
        `SELECT a.id, a.name, a.linkedin_handle, a.email, a.bio_short
       FROM event_attendees ea
       JOIN events e ON e.id = ea.event_id
       JOIN attendees a ON a.id = ea.attendee_id
       LEFT JOIN enrichments en ON en.attendee_id = a.id
      WHERE e.user_status = 'going' AND e.start_at IS NOT NULL
        AND datetime(e.start_at) >= datetime('now')
        AND ea.is_host = 0 AND en.attendee_id IS NULL
      GROUP BY a.id
      ORDER BY datetime(MIN(e.start_at)) ASC,
               (SELECT COUNT(*) FROM event_attendees seen WHERE seen.attendee_id = a.id) DESC
      LIMIT ?`,
      )
      .all(limit);
  } else return jerr("pass ?attendee=, ?event= or ?upcoming=1", 400);

  const out: any[] = [];
  for (const a of targets) out.push({ name: a.name, ...(await P.fn(d, key, a, !!aid)) });
  return jsonResponse({ ok: true, provider, enriched: out });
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
  "Read-only access to the Serendipity event pool: community-curated events and who's going. Start with stats or list_events, drill in with get_event, find people with search_people. Public data only.";

const MCP = mcpServer({
  serverInfo: SERENDIPITY_MCP_SERVER_INFO,
  capabilities: SERENDIPITY_MCP_CAPABILITIES,
  instructions: SERENDIPITY_MCP_INSTRUCTIONS,
});

// public-safe projection of an attendee row — mirrors what attendeeRow renders.
// NO email / phone / raw_json: those columns aren't even SELECT'd by the query
// layer, and this mapper is the second guardrail.
//
// THE TYPE IS THE PUBLIC SCHEMA, so it is worth reading as one. The first block
// is what every caller gets; the second is what mcpAttendee itself adds when the
// row carries it; the third is the per-query extensions three callers bolt on
// after the fact, which is why they are declared here rather than at each site.
// A projection whose shape is stated in one place is also the easier guardrail
// to audit against the no-email/no-phone rule above.
type McpAttendee = {
  name: any;
  role: any;
  company: any;
  location: any;
  bio: any;
  times_seen: number | null;

  is_host?: boolean;
  socials?: Record<string, string>;

  going_to?: any[]; // mcpSearchPeople: upcoming events, ascending
  been_to?: any[]; // mcpSearchPeople: past events, already descending
  events?: number; // mcpFrequentPeople: how many events they turned up at
  shared?: number; // mcpCoAttendees: events shared with the subject
  shared_events?: string[];
};

function mcpAttendee(a): McpAttendee {
  const socials: Record<string, string> = {};
  if (a.twitter_handle) socials.x = "https://x.com/" + String(a.twitter_handle).replace(/^@/, "");
  if (a.linkedin_url) socials.linkedin = a.linkedin_url;
  else if (a.linkedin_handle) socials.linkedin = "https://linkedin.com/in/" + a.linkedin_handle;
  if (a.instagram_handle) socials.instagram = "https://www.instagram.com/" + String(a.instagram_handle).replace(/^@/, "");
  if (a.website) socials.website = a.website;
  const o: McpAttendee = {
    name: a.name,
    role: a.role || null,
    company: a.company || null,
    location: a.location || null,
    bio: a.bio_short || null,
    times_seen: a.times_seen != null ? Number(a.times_seen) : null,
  };
  if (a.is_host != null) o.is_host = !!Number(a.is_host);
  if (Object.keys(socials).length) o.socials = socials;
  return o;
}

function mcpEventSummary(e, tags: Map<string, any> | null = null) {
  const summary: Record<string, any> = {
    id: e.id,
    name: e.name,
    start_at: e.start_at || null,
    location: e.location || null,
    url: e.url || (e.id ? "https://lu.ma/" + e.id : null),
    going: Number(e.attendee_count || 0),
    hosts: Number(e.host_count || 0),
    // RSVP tier: "going" means a contributor actually RSVP'd / is hosting — the
    // first-class events. "invited"/"pending"/"waitlisted"/unknown are synced from
    // browsing a Luma feed without RSVPing — no roster, second-class.
    attending: e.user_status === "going",
    rsvp: e.user_status || "unknown",
    contributors: e.contributors || null,
  };
  // Clef's stored topic + format (serendipity/event-tags.ts), or null when this event
  // has not been tagged yet. Null means UNREAD, never "no topic", so the key is
  // omitted entirely by callers that never read the tags at all.
  if (tags) summary.tags = mcpTags(tags.get(e.id));
  return summary;
}

// people search: one query for the matches, one IN(...) query for their events
// (two D1 subrequests total, no N+1).
async function mcpSearchPeople(d, q, limit) {
  const term = "%" + String(q).replace(/[\\%_]/g, "\\$&") + "%";
  const people = await withCompanies((c) =>
    d
      .prepare(
        `SELECT ${pubCols(c)}
       FROM attendees a ${c.join}
      WHERE a.name LIKE ? ESCAPE '\\'
      ORDER BY times_seen DESC, a.name ASC
      LIMIT ?`,
      )
      .all(term, limit),
  );
  if (!people.length) return [];
  const ids = people.map((p) => p.id);
  const ph = ids.map(() => "?").join(",");
  const memberships = await d
    .prepare(
      `SELECT ea.attendee_id, e.id AS event_id, e.name AS event_name, e.start_at, ea.is_host
       FROM event_attendees ea JOIN events e ON e.id = ea.event_id
      WHERE ea.attendee_id IN (${ph})
      ORDER BY e.start_at DESC`,
    )
    .all(...ids);
  const byPerson = new Map();
  for (const m of memberships) {
    byPerson
      .getOrInsertComputed(m.attendee_id, () => [])
      .push({ id: m.event_id, name: m.event_name, start_at: m.start_at || null, is_host: !!Number(m.is_host) });
  }
  const now = Date.now();
  return people.map((p) => {
    const o = mcpAttendee(p);
    const evs = byPerson.get(p.id) || [];
    // split each person's events into what they're going to (upcoming) vs have
    // been to (past), so a caller can read both their trajectory and their reach.
    o.going_to = evs
      .filter((e) => !e.start_at || new Date(e.start_at).getTime() >= now)
      .sort((a, b) => new Date(a.start_at || 0).getTime() - new Date(b.start_at || 0).getTime());
    o.been_to = evs.filter((e) => e.start_at && new Date(e.start_at).getTime() < now); // already DESC
    return o;
  });
}

// resolve a contributor (by their cookie id / user_key, a user_key prefix, or
// their label) and return every event they fed into the pool, split into
// upcoming (going to) and past (been to). the contributor->events mapping is
// already public on the dashboard ("Contributed by <label>" per event); this
// just lets you pivot on it. only an 8-char key prefix is ever echoed back.
async function mcpContributorEvents(d, contributor) {
  const key = String(contributor || "").trim();
  if (!key) return null;
  const c = await d
    .prepare(
      `SELECT user_key, label, luma_user_id, enabled FROM user_cookies
      WHERE user_key = ?1 OR label = ?1 OR user_key LIKE ?2 ESCAPE '\\' LIMIT 1`,
    )
    .get(key, key.replace(/[\\%_]/g, "\\$&") + "%");
  if (!c) return null;
  const rows = await d
    .prepare(
      `SELECT e.id, e.name, e.start_at, e.location, e.url,
            (SELECT COUNT(*) FROM event_attendees ea WHERE ea.event_id = e.id AND ea.is_host = 0) AS attendee_count,
            (SELECT COUNT(*) FROM event_attendees ea WHERE ea.event_id = e.id AND ea.is_host = 1) AS host_count
       FROM event_contributions ec JOIN events e ON e.id = ec.event_id
      WHERE ec.user_key = ? ORDER BY e.start_at`,
    )
    .all(c.user_key);
  const now = Date.now();
  const summaries = rows.map((e) => mcpEventSummary(e));
  return {
    contributor: { label: c.label || null, id_prefix: String(c.user_key).slice(0, 8), luma_user_id: c.luma_user_id || null, enabled: Number(c.enabled) === 1 },
    total: rows.length,
    going_to: summaries.filter((e) => !e.start_at || new Date(e.start_at).getTime() >= now),
    been_to: summaries
      .filter((e) => e.start_at && new Date(e.start_at).getTime() < now)
      .sort((a, b) => new Date(b.start_at).getTime() - new Date(a.start_at).getTime()),
  };
}

async function mcpListContributors(d) {
  const rows = await d
    .prepare(
      `SELECT uc.label, uc.enabled, uc.luma_user_id, substr(uc.user_key, 1, 8) AS id_prefix,
            (SELECT COUNT(*) FROM event_contributions ec WHERE ec.user_key = uc.user_key) AS events
       FROM user_cookies uc ORDER BY events DESC, uc.updated_at DESC`,
    )
    .all();
  return rows.map((r) => ({
    label: r.label || null,
    id_prefix: r.id_prefix,
    luma_user_id: r.luma_user_id || null,
    enabled: Number(r.enabled) === 1,
    events: Number(r.events),
  }));
}

// ── social graph: frequency + co-attendance ──────────────────────────────────
// all read-only, public surface only (same projection as search_people; the
// who-overlaps-with-whom is already implicit in the public guest lists, this
// just computes it). co-attendance counts hosts and guests alike: being at the
// same event is the edge.
function pubCols(c: CompanySource) {
  return `a.id, a.name, a.bio_short,
            (SELECT COUNT(*) FROM event_attendees seen WHERE seen.attendee_id = a.id) AS times_seen,
            a.website,
            a.twitter_handle, a.linkedin_handle, a.instagram_handle,
            ${c.company}, en.role, en.location, en.linkedin_url`;
}

// best-match attendee for a name (most-seen wins ties).
async function mcpResolvePerson(d, q) {
  const term = "%" + String(q || "").replace(/[\\%_]/g, "\\$&") + "%";
  return withCompanies((c) =>
    d
      .prepare(
        `SELECT ${pubCols(c)} FROM attendees a ${c.join}
      WHERE a.name LIKE ? ESCAPE '\\' ORDER BY times_seen DESC, a.name ASC LIMIT 1`,
      )
      .get(term),
  );
}

// who shows up across the most events (who you're seeing a lot); optional slice.
//
// The counts come from event_attendees alone, and only the top `window` of them
// get a name and the per-person columns. Grouping the full join instead read
// 253,515 D1 rows a call on 2026-12-11 (51,854 guest rows, 26,800 people), and
// this shape read 79,810 for the same 25 people. The (event_id, attendee_id)
// primary key makes COUNT(*) the distinct-event count, and the foreign key
// keeps every counted id in attendees.
async function mcpFrequentPeople(d, when, limit) {
  let from = "event_attendees ea",
    binds: any[] = [];
  if (when === "upcoming" || when === "past") {
    const nowIso = new Date().toISOString();
    from += ` JOIN events e ON e.id = ea.event_id WHERE ${when === "upcoming" ? "(e.start_at IS NULL OR e.start_at >= ?)" : "(e.start_at IS NOT NULL AND e.start_at < ?)"}`;
    binds.push(nowIso);
  }
  const read = (window: number) =>
    withCompanies((c) =>
      d
        .prepare(
          `WITH top AS MATERIALIZED (
             SELECT ea.attendee_id AS id, COUNT(*) AS events FROM ${from}
              GROUP BY ea.attendee_id ORDER BY events DESC LIMIT ?),
           cut AS (SELECT events FROM top ORDER BY events DESC LIMIT 1 OFFSET ?)
         SELECT ${pubCols(c)}, t.events,
                (SELECT COUNT(*) FROM top) AS top_rows, (SELECT MIN(events) FROM top) AS top_min
           FROM top t JOIN attendees a ON a.id = t.id
           ${c.join}
          WHERE t.events >= COALESCE((SELECT events FROM cut), 0)
          ORDER BY t.events DESC, a.name ASC, a.id ASC LIMIT ?`,
        )
        .all(...binds, window, limit - 1, limit),
    );
  // Names break ties, so a window that ends inside the cut's tie can drop a
  // name that sorts first. A full window means the tie may go on past it, and
  // the read repeats without a window (LIMIT -1).
  let rows = await read(Math.max(limit * 4, 100));
  if (rows.length && rows[0].top_rows >= Math.max(limit * 4, 100) && rows[0].top_min >= rows[rows.length - 1].events) rows = await read(-1);
  return rows.map((r) => {
    const o = mcpAttendee(r);
    o.events = Number(r.events);
    return o;
  });
}

// one person's strongest co-attendees + the events they share.
async function mcpCoAttendees(d, q, limit) {
  const person = await mcpResolvePerson(d, q);
  if (!person) return null;
  const [rows, tot] = await Promise.all([
    withCompanies((c) =>
      d
        .prepare(
          `SELECT ${pubCols(c)}, COUNT(*) AS shared, GROUP_CONCAT(e.name, '|||') AS shared_names
         FROM event_attendees ea
         JOIN attendees a ON a.id = ea.attendee_id
         JOIN events e ON e.id = ea.event_id
         ${c.join}
        WHERE ea.event_id IN (SELECT event_id FROM event_attendees WHERE attendee_id = ?1)
          AND ea.attendee_id != ?1
        GROUP BY a.id ORDER BY shared DESC, times_seen DESC, a.name ASC LIMIT ?2`,
        )
        .all(person.id, limit),
    ),
    d.prepare(`SELECT COUNT(DISTINCT event_id) AS n FROM event_attendees WHERE attendee_id = ?`).get(person.id),
  ]);
  return {
    person: mcpAttendee(person),
    events_attended: tot ? Number(tot.n) : 0,
    co_attendees: rows.map((r) => {
      const o = mcpAttendee(r);
      o.shared = Number(r.shared);
      o.shared_events = (r.shared_names || "").split("|||").filter(Boolean);
      return o;
    }),
  };
}

// the tightest co-attendance pairs pool-wide (who's seeing who).
async function mcpConnections(d, minShared, limit) {
  const rows = await d
    .prepare(
      `SELECT a1.attendee_id AS id1, a2.attendee_id AS id2,
            COUNT(*) AS shared, GROUP_CONCAT(e.name, '|||') AS shared_names
       FROM event_attendees a1
       JOIN event_attendees a2 ON a1.event_id = a2.event_id AND a1.attendee_id < a2.attendee_id
       JOIN events e ON e.id = a1.event_id
      GROUP BY a1.attendee_id, a2.attendee_id
     HAVING shared >= ?1 ORDER BY shared DESC LIMIT ?2`,
    )
    .all(minShared, limit);
  if (!rows.length) return [];
  const ids = [...new Set(rows.flatMap((r) => [r.id1, r.id2]))];
  const ph = ids.map(() => "?").join(",");
  const people = await withCompanies((c) =>
    d.prepare(`SELECT a.id, a.name, ${c.company}, en.role FROM attendees a ${c.join} WHERE a.id IN (${ph})`).all(...ids),
  );
  const byId = new Map(people.map((p) => [p.id, { name: p.name, role: p.role || null, company: p.company || null }]));
  return rows.map((r) => ({
    a: byId.get(r.id1) || { name: "?" },
    b: byId.get(r.id2) || { name: "?" },
    shared: Number(r.shared),
    shared_events: (r.shared_names || "").split("|||").filter(Boolean),
  }));
}

// the events two named people both attended (did they cross paths, and where).
async function mcpSharedEvents(d, qa, qb) {
  // The two names share no dependency; resolve them in one D1 latency window.
  // The common found/found path then needs two rounds (resolve, shared events),
  // not a three-read waterfall. A miss may spend one otherwise-skipped lookup,
  // bounded to this pair and still within the same wall-clock round.
  const [a, b] = await Promise.all([mcpResolvePerson(d, qa), mcpResolvePerson(d, qb)]);
  if (!a) return { _missing: qa };
  if (!b) return { _missing: qb };
  const rows = await d
    .prepare(
      `SELECT e.id, e.name, e.start_at, e.location, e.url,
            (SELECT COUNT(*) FROM event_attendees x WHERE x.event_id = e.id AND x.is_host = 0) AS attendee_count,
            (SELECT COUNT(*) FROM event_attendees x WHERE x.event_id = e.id AND x.is_host = 1) AS host_count
       FROM events e
      WHERE e.id IN (SELECT event_id FROM event_attendees WHERE attendee_id = ?1)
        AND e.id IN (SELECT event_id FROM event_attendees WHERE attendee_id = ?2)
      ORDER BY e.start_at DESC`,
    )
    .all(a.id, b.id);
  return { a: mcpAttendee(a), b: mcpAttendee(b), shared_count: rows.length, shared_events: rows.map((e) => mcpEventSummary(e)) };
}

const MCP_TOOL_DEFINITIONS = [
  {
    name: "list_events",
    annotations: { readOnlyHint: true },
    description:
      'List events in the Serendipity pool, each with a head count of who\'s going, an RSVP tier, and a classified topic and format with confidences (null until an event is tagged; filter with topic/format). The pool mixes events a contributor actually RSVP\'d to or hosts (rsvp:"going" — first-class, the ones with real rosters) with events synced from just browsing a Luma feed (rsvp:"invited"/"pending"/etc — no roster, second-class). By default only the going (RSVP\'d) events are returned, with a discovered_hidden count noting how many browsed events were omitted; pass rsvp:"all" to include them (first-class first) or rsvp:"discovered" for only the browsed ones. Each event carries attending (bool) + rsvp (raw status). Defaults to upcoming, soonest first.',
    inputSchema: {
      type: "object",
      properties: {
        when: { type: "string", enum: ["upcoming", "past", "all"], description: 'which time slice to return (default "upcoming")' },
        rsvp: {
          type: "string",
          enum: ["going", "all", "discovered"],
          description:
            'RSVP tier: "going" = only events a contributor RSVP\'d to / hosts (default); "all" = include browsed-but-not-RSVP\'d events, first-class first; "discovered" = only the browsed ones',
        },
        q: { type: "string", description: "optional case-insensitive filter on event name, location, or contributor" },
        topic: {
          type: "string",
          enum: [...EVENT_TOPICS],
          description: "optional: only events whose classified topic is this. Untagged or low-confidence events never match, and are counted in `untagged`",
        },
        format: {
          type: "string",
          enum: [...EVENT_FORMATS],
          description: "optional: only events whose classified format is this (talks, meal, social, ...). Same untagged rule as topic",
        },
        limit: { type: "integer", minimum: 1, maximum: 200, description: "max events to return (default 50)" },
      },
    },
  },
  {
    name: "get_event",
    annotations: { readOnlyHint: true },
    description:
      "Full detail for one event by id: description, time, location, Luma link, hosts, the guest list (who's going, with role/company/socials when known), and which contributors added it.",
    inputSchema: {
      type: "object",
      properties: { id: { type: "string", description: "the event id, as returned by list_events" } },
      required: ["id"],
    },
  },
  {
    name: "search_people",
    annotations: { readOnlyHint: true },
    description:
      "Search people across all events by name. Returns who they are (role/company/socials when known), how many events they've turned up at, and their events split into going_to (upcoming) and been_to (past), so you see both trajectory and reach.",
    inputSchema: {
      type: "object",
      properties: {
        q: { type: "string", description: "a name or partial name to search for" },
        limit: { type: "integer", minimum: 1, maximum: 100, description: "max people to return (default 25)" },
      },
      required: ["q"],
    },
  },
  {
    name: "list_contributors",
    annotations: { readOnlyHint: true },
    description:
      "List the contributors feeding the pool (the people who synced a Luma feed): their label, an 8-char id prefix, and how many events each has fed in. Use the label or id prefix with contributor_events.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "contributor_events",
    annotations: { readOnlyHint: true },
    description:
      "Given a contributor (their cookie id / user_key, an id prefix, or their label), return every event they fed into the pool, split into going_to (upcoming) and been_to (past). This is one contributor's whole event footprint.",
    inputSchema: {
      type: "object",
      properties: { contributor: { type: "string", description: "a contributor's cookie id (user_key), an id prefix from list_contributors, or their label" } },
      required: ["contributor"],
    },
  },
  {
    name: "frequent_people",
    annotations: { readOnlyHint: true },
    description:
      "The people who show up across the most events in the pool (who you're seeing a lot), each with an event count. Optionally restrict the count to upcoming or past.",
    inputSchema: {
      type: "object",
      properties: {
        when: { type: "string", enum: ["upcoming", "past", "all"], description: "restrict the count to a slice (default all)" },
        limit: { type: "integer", minimum: 1, maximum: 100, description: "max people (default 25)" },
      },
    },
  },
  {
    name: "co_attendees",
    annotations: { readOnlyHint: true },
    description:
      'Given a person by name, who they cross paths with most: the people most often at the same events, with a shared-event count and the names of those shared events. Pass your own name to answer "who am I seeing a lot".',
    inputSchema: {
      type: "object",
      properties: {
        q: { type: "string", description: "a name or partial name" },
        limit: { type: "integer", minimum: 1, maximum: 100, description: "max co-attendees (default 25)" },
      },
      required: ["q"],
    },
  },
  {
    name: "connections",
    annotations: { readOnlyHint: true },
    description:
      "The tightest co-attendance pairs in the whole pool (who's seeing who): pairs of people who keep turning up at the same events, with the shared count and the shared event names. The relationship graph's strongest edges.",
    inputSchema: {
      type: "object",
      properties: {
        min_shared: { type: "integer", minimum: 1, description: "only pairs sharing at least this many events (default 2)" },
        limit: { type: "integer", minimum: 1, maximum: 100, description: "max pairs (default 25)" },
      },
    },
  },
  {
    name: "shared_events",
    annotations: { readOnlyHint: true },
    description: "Given two people by name, the events they both attended (did these two cross paths, and where).",
    inputSchema: {
      type: "object",
      properties: {
        a: { type: "string", description: "first person's name" },
        b: { type: "string", description: "second person's name" },
      },
      required: ["a", "b"],
    },
  },
  {
    name: "stats",
    annotations: { readOnlyHint: true },
    description: "Overview of the pool: upcoming/past event counts, distinct people seen, and active contributors.",
    inputSchema: { type: "object", properties: {} },
  },
];

export const MCP_TOOLS = MCP_TOOL_DEFINITIONS.map((tool) => mcpTool(tool));

// run a tool. returns a plain object on success, or { _error } for a tool-level
// error (bad args / not found) the caller surfaces as an MCP isError result.
// The dispatcher's contract with its two callers (/serendipity/mcp below, and
// the site Worker through serendipityFindEvents). The payload is whatever the
// tool answers, so it is deliberately open; the two UNDERSCORED fields are the
// control channel and are the reason this type is written down at all. Both
// callers branch on them, and an unnamed union of a dozen result literals could
// not say so.
type McpToolResult = {
  _unknown?: true; // no tool by that name — the caller answers -32602
  _error?: string; // the tool ran and refused — an isError RESULT, not an RPC error
  [field: string]: any;
};

async function mcpCallTool(d, name, args): Promise<McpToolResult> {
  args = args || {};
  if (name === "list_events") {
    const when = ["upcoming", "past", "all"].includes(args.when) ? args.when : "upcoming";
    const limit = Math.min(Math.max(parseInt(args.limit, 10) || 50, 1), 200);
    const q = args.q != null && String(args.q).trim() ? String(args.q).toLowerCase() : null;
    // rsvp tier (mcpEventSummary says what "going" means): default to the RSVP'd
    // events; "all" includes the discovered pile (first-class first),
    // "discovered" returns only the not-RSVP'd ones.
    const rsvp = ["going", "all", "discovered"].includes(args.rsvp) ? args.rsvp : "going";
    const now = Date.now();
    let [rows, tags] = await Promise.all([queryEvents(d), queryEventTags(d)]);
    if (when === "upcoming") rows = rows.filter((e) => !e.start_at || new Date(e.start_at).getTime() >= now);
    else if (when === "past")
      rows = rows
        .filter((e) => e.start_at && new Date(e.start_at).getTime() < now)
        .sort((a, b) => new Date(b.start_at).getTime() - new Date(a.start_at).getTime());
    if (q) rows = rows.filter((e) => [e.name, e.location, e.contributors].some((v) => v && String(v).toLowerCase().includes(q)));
    // A topic/format filter can only match what was classified with confidence,
    // so it also reports how many events in the slice it could not judge. Without
    // that count, "2 AI events" and "2 AI events out of the 9 we could read" are
    // the same answer.
    const topic = EVENT_TOPICS.includes(args.topic) ? args.topic : null;
    const format = EVENT_FORMATS.includes(args.format) ? args.format : null;
    let untagged: number | undefined;
    if (topic || format) {
      const judged = (e, field) => {
        const t = tags.get(e.id);
        return t && Number(t[`${field}_confidence`]) >= TAG_MIN_CONFIDENCE ? t[field] : null;
      };
      untagged = rows.filter((e) => (topic && judged(e, "topic") == null) || (format && judged(e, "format") == null)).length;
      rows = rows.filter((e) => (!topic || judged(e, "topic") === topic) && (!format || judged(e, "format") === format));
    }
    const matched = rows.length; // after when + q, before rsvp tier
    const goingCount = rows.filter((e) => e.user_status === "going").length;
    if (rsvp === "going") rows = rows.filter((e) => e.user_status === "going");
    else if (rsvp === "discovered") rows = rows.filter((e) => e.user_status !== "going");
    else rows = rows.slice().sort((a, b) => Number(b.user_status === "going") - Number(a.user_status === "going")); // stable: first-class first, date order kept within tier
    const total = rows.length;
    const shown = rows.slice(0, limit);
    const counts = await readEventCounts(d, shown);
    const events = shown.map((e) => mcpEventSummary({ ...e, ...counts.get(e.id) }, tags));
    const out: {
      when: any;
      rsvp: any;
      total: number;
      returned: number;
      events: any[];
      discovered_hidden?: number;
      topic?: string;
      format?: string;
      untagged?: number;
    } = { when, rsvp, total, returned: events.length, events };
    if (topic) out.topic = topic;
    if (format) out.format = format;
    if (untagged !== undefined) out.untagged = untagged;
    if (rsvp === "going") out.discovered_hidden = matched - goingCount; // transparency: not-RSVP'd events omitted from this view
    return out;
  }
  if (name === "get_event") {
    const id = String(args.id || "").trim();
    if (!id) return { _error: "id is required" };
    const [ev, rows, contributors, tags] = await Promise.all([queryEvent(d, id), queryEventAttendees(d, id), queryContributors(d, id), queryEventTag(d, id)]);
    if (!ev) return { _error: 'no event with id "' + id + '" is in the pool' };
    const hosts = rows.filter((a) => a.is_host).map(mcpAttendee);
    const guests = rows
      .filter((a) => !a.is_host)
      .map((a) => ({ ...a, _s: attendeeScore(a) }))
      .sort((a, b) => b._s - a._s || a.name.localeCompare(b.name))
      .map(mcpAttendee);
    return {
      event: {
        id: ev.id,
        name: ev.name,
        description: ev.description || null,
        start_at: ev.start_at || null,
        end_at: ev.end_at || null,
        location: ev.location || null,
        url: ev.url || (ev.id ? "https://lu.ma/" + ev.id : null),
        status: ev.user_status || null,
        tags: mcpTags(tags),
      },
      hosts,
      going: guests.length,
      attendees: guests,
      contributors: contributors.map((c) => c.label),
    };
  }
  if (name === "search_people") {
    const q = String(args.q || "").trim();
    if (!q) return { _error: "q is required" };
    const limit = Math.min(Math.max(parseInt(args.limit, 10) || 25, 1), 100);
    const people = await mcpSearchPeople(d, q, limit);
    return { query: q, returned: people.length, people };
  }
  if (name === "list_contributors") {
    return { contributors: await mcpListContributors(d) };
  }
  if (name === "contributor_events") {
    const c = String(args.contributor || "").trim();
    if (!c) return { _error: "contributor is required (a cookie id / user_key, an id prefix, or a label)" };
    const out = await mcpContributorEvents(d, c);
    if (!out) return { _error: 'no contributor matching "' + c + '" (try list_contributors)' };
    return out;
  }
  if (name === "frequent_people") {
    const when = ["upcoming", "past", "all"].includes(args.when) ? args.when : "all";
    const limit = Math.min(Math.max(parseInt(args.limit, 10) || 25, 1), 100);
    const people = await mcpFrequentPeople(d, when, limit);
    return { when, returned: people.length, people };
  }
  if (name === "co_attendees") {
    const q = String(args.q || "").trim();
    if (!q) return { _error: "q is required (a person's name)" };
    const limit = Math.min(Math.max(parseInt(args.limit, 10) || 25, 1), 100);
    const out = await mcpCoAttendees(d, q, limit);
    if (!out) return { _error: 'no person matching "' + q + '" (try search_people)' };
    return out;
  }
  if (name === "connections") {
    const minShared = Math.max(parseInt(args.min_shared, 10) || 2, 1);
    const limit = Math.min(Math.max(parseInt(args.limit, 10) || 25, 1), 100);
    return { min_shared: minShared, pairs: await mcpConnections(d, minShared, limit) };
  }
  if (name === "shared_events") {
    const a = String(args.a || "").trim(),
      b = String(args.b || "").trim();
    if (!a || !b) return { _error: "both a and b (person names) are required" };
    const out = await mcpSharedEvents(d, a, b);
    if (out._missing) return { _error: 'no person matching "' + out._missing + '"' };
    return out;
  }
  if (name === "stats") {
    const [events, contributors, attRow] = await Promise.all([
      d.prepare("SELECT start_at FROM events").all(),
      countContributors(d),
      d.prepare("SELECT COUNT(*) AS n FROM attendees").get(),
    ]);
    const now = Date.now();
    const upcoming = events.filter((e) => !e.start_at || new Date(e.start_at).getTime() >= now).length;
    return {
      events_total: events.length,
      events_upcoming: upcoming,
      events_past: events.length - upcoming,
      people: attRow ? Number(attRow.n) : 0,
      contributors,
    };
  }
  return { _unknown: true };
}

// The one Serendipity tool the SITE's /mcp also offers, as `find_events`.
//
// Two MCP servers on one origin is right for agents that read the agent card and
// pick a door, and wrong for anything that only ever knocks on one. WebMCP is the
// second kind: Cloudflare's bridge reads a single endpoint (`/mcp` by default) and
// registers whatever it finds, so a tool living only at /serendipity/mcp is
// invisible to every agent browsing the page. This wrapper is how the site server
// borrows exactly one tool without a second implementation of it — `mcpCallTool`
// is the same function /serendipity/mcp dispatches into, so the two cannot answer
// differently, and the schema stays declared once at each door.
//
// Deliberately ONE tool rather than a general proxy. get_event and search_people
// are drill-downs that only make sense once you are inside the pool, and a bridge
// that hoisted all ten tools here would put nine more names in front of a model
// that already has the site server's own.
export async function serendipityFindEvents(env, args) {
  if (!env?.SERENDIPITY_DB) return { _error: "the event pool is not bound on this deployment" };
  return mcpCallTool(db(env), "list_events", args || {});
}

// exported for the contract suite: the protocol-level methods (server/discover,
// initialize, the list surfaces, the version + header gate) touch no database,
// so they are drivable with a null `d`. Same reason shouldUseWorkersCache was
// pulled into lib/cache.ts: a dispatcher-private function is a function no
// test can reach, and the bug that taught us that shipped through a green CI.
export async function handleMcp(request, env, d) {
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

export async function handleSerendipity(request, env, ctx, url = new URL(request.url)) {
  let path = url.pathname.replace(/(?<!\/)\/+$/, "") || PREFIX;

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
  if (
    request.method === "POST" &&
    (path === `${PREFIX}/sync` ||
      path === `${PREFIX}/sync-descriptions` ||
      path === `${PREFIX}/enrich` ||
      path === `${PREFIX}/tag` ||
      path === `${PREFIX}/companies` ||
      path === `${PREFIX}/roles` ||
      path === `${PREFIX}/cookies` ||
      path === `${PREFIX}/add-event`)
  ) {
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
    if (request.method === "POST" && path === `${PREFIX}/cookies`) res = await handleCookies(request, env, d, uid);
    else if (request.method === "POST" && path === `${PREFIX}/add-event`) res = await handleAddEvent(request, env, d, uid);
    // The plain GET is a built file served by index.ts (routeSerendipity), so this
    // arm renders a flash-message view, a HEAD, or local dev's missing bake.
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
