import { isSubrequestLimit } from "../src/worker/lib/budget.ts";
import type { Budget } from "../src/worker/lib/budget.ts";
import { asList, asRecord, asText } from "../src/worker/lib/parse.ts";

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
export const LIST_CAP = 30; // most events pulled from ONE calendar/category/place URL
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
// The WHERE skips a row that already matches: D1 bills an identical rewrite as
// written rows (2 with a bio, 0 with the WHERE, workerd 2026-12-26). IS NOT,
// because <> is NULL against a NULL column and would drop the write.
export const UPSERT_ATTENDEE = `INSERT INTO attendees (id,name,email,avatar_url,bio_short,website,twitter_handle,linkedin_handle,instagram_handle,tiktok_handle,youtube_handle,first_seen_at,times_seen)
 VALUES (?,?,?,?,?,?,?,?,?,?,?,datetime('now'),1)
 ON CONFLICT(id) DO UPDATE SET name=excluded.name,avatar_url=excluded.avatar_url,bio_short=excluded.bio_short,website=excluded.website,
   twitter_handle=excluded.twitter_handle,linkedin_handle=excluded.linkedin_handle,instagram_handle=excluded.instagram_handle,
   tiktok_handle=excluded.tiktok_handle,youtube_handle=excluded.youtube_handle
 WHERE attendees.name IS NOT excluded.name OR attendees.avatar_url IS NOT excluded.avatar_url OR attendees.bio_short IS NOT excluded.bio_short
   OR attendees.website IS NOT excluded.website OR attendees.twitter_handle IS NOT excluded.twitter_handle
   OR attendees.linkedin_handle IS NOT excluded.linkedin_handle OR attendees.instagram_handle IS NOT excluded.instagram_handle
   OR attendees.tiktok_handle IS NOT excluded.tiktok_handle OR attendees.youtube_handle IS NOT excluded.youtube_handle`;
export const UPSERT_HOST = `INSERT INTO event_attendees (event_id,attendee_id,is_host) VALUES (?,?,1)
 ON CONFLICT(event_id,attendee_id) DO UPDATE SET is_host=1 WHERE event_attendees.is_host IS NOT 1`;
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
const MERGED_STATUS = `CASE WHEN events.user_status='going' OR excluded.user_status='going' THEN 'going'
     WHEN events.user_status='invited' OR excluded.user_status='invited' THEN 'invited'
     WHEN events.user_status='pending' OR excluded.user_status='pending' THEN 'pending'
     WHEN events.user_status='waitlisted' OR excluded.user_status='waitlisted' THEN 'waitlisted' ELSE excluded.user_status END`;
// The WHERE compares each merged column with what its SET would store, since a
// feed row that lost its description or ticket key changes nothing. synced_at
// moves only with the row, so it dates the last change and SYNC_OK_KEY's record
// dates the last sync.
export const UPSERT_EVENT = `INSERT INTO events (id,name,description,start_at,end_at,location,cover_url,url,geo_latitude,geo_longitude,ticket_key,user_status,synced_at)
 VALUES (?,?,?,?,?,?,?,?,?,?,?,?,datetime('now'))
 ON CONFLICT(id) DO UPDATE SET name=excluded.name,description=COALESCE(excluded.description,events.description),start_at=excluded.start_at,end_at=excluded.end_at,
   location=excluded.location,cover_url=excluded.cover_url,url=excluded.url,geo_latitude=excluded.geo_latitude,geo_longitude=excluded.geo_longitude,
   ticket_key=COALESCE(events.ticket_key,excluded.ticket_key),
   user_status=${MERGED_STATUS},
   synced_at=datetime('now')
 WHERE events.name IS NOT excluded.name OR events.description IS NOT COALESCE(excluded.description,events.description)
   OR events.start_at IS NOT excluded.start_at OR events.end_at IS NOT excluded.end_at OR events.location IS NOT excluded.location
   OR events.cover_url IS NOT excluded.cover_url OR events.url IS NOT excluded.url
   OR events.geo_latitude IS NOT excluded.geo_latitude OR events.geo_longitude IS NOT excluded.geo_longitude
   OR events.ticket_key IS NOT COALESCE(events.ticket_key,excluded.ticket_key) OR events.user_status IS NOT ${MERGED_STATUS}`;

// sync one contributor's events into the pool. All writes are collected then
// run via d.batch() (one D1 call per 50 statements; see db()). Returns
// {synced} or {error}.
//
// The pool is counted before and after INSIDE the write batch, so how many of
// the fetched events were new costs no extra D1 call. `jarWritten` says the
// stored jar changed: Luma rotated a key (the session staying warm) or a legacy
// row shed its non-luma cookies on load.
export async function syncEvents(d, userKey, cookiesJson) {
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
        S.push(d.stmt(UPSERT_HOST, e.id, h.id));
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
export async function addEventsByLink(d, uid, raw) {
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
        S.push(d.stmt(UPSERT_HOST, e.id, h.id));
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

export const GUEST_SYNC_KEY = "serendipity_guest_sync_";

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
export async function syncGuests(d, eventId, userKey, cookiesJson, budget: Budget | null = null) {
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
export async function syncDescriptions(d, userKey, cookiesJson, limit) {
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
