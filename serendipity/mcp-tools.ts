import type { CompanySource } from "./queries.ts";
import { httpUrl } from "../src/worker/lib/http.ts";
import { mcpTool } from "../src/worker/lib/mcp-tools.ts";
import { EVENT_FORMATS, EVENT_TOPICS, TAG_MIN_CONFIDENCE } from "./event-tags.ts";
import { attendeeScore } from "./attendees.ts";
import {
  db,
  withCompanies,
  queryEvents,
  readEventCounts,
  queryEvent,
  queryEventAttendees,
  queryContributors,
  countContributors,
  queryEventTags,
  queryEventTag,
} from "./queries.ts";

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
  const linkedin = httpUrl(a.linkedin_url);
  if (linkedin) socials.linkedin = linkedin;
  else if (a.linkedin_handle) socials.linkedin = "https://linkedin.com/in/" + a.linkedin_handle;
  if (a.instagram_handle) socials.instagram = "https://www.instagram.com/" + String(a.instagram_handle).replace(/^@/, "");
  const website = httpUrl(a.website);
  if (website) socials.website = website;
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
  return withEvents(d, people);
}

// one IN(...) query for every listed person's events, returned in the order
// the people came in.
async function withEvents(d, people) {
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

export const LOOKUP_HANDLES_MAX = 50;

/** An X handle as a caller passes it ("@Acme", "acme", "https://x.com/acme"),
 *  lowercased, or null when it is not one. X handles are 1 to 15 letters,
 *  digits and underscores, and X matches them without case. */
export function xHandle(raw: string) {
  const handle = raw
    .trim()
    .replace(/^(?:https?:\/\/)?(?:www\.)?(?:x|twitter)\.com\//i, "")
    .replace(/^@/, "")
    .replace(/[/?#].*$/, "");
  return /^[A-Za-z0-9_]{1,15}$/.test(handle) ? handle.toLowerCase() : null;
}

// The person who lists each handle on Luma, most-seen first when two do.
// Luma stores the handle as typed: a sample of 96 on 2026-12-19 had 25 in mixed
// case, none as URLs. Without this index the lower(ltrim(...)) key scanned all
// 26,795 attendees a call that day. The query's key and its IS NOT NULL must
// match the index word for word, or SQLite won't use it. Migration 0007.
export const ATTENDEE_HANDLE_INDEX_DDL =
  "CREATE INDEX IF NOT EXISTS idx_attendees_handle ON attendees(lower(ltrim(trim(twitter_handle), '@'))) WHERE twitter_handle IS NOT NULL";

async function mcpLookupHandles(d, handles: string[]) {
  await d.prepare(ATTENDEE_HANDLE_INDEX_DDL).run();
  const key = "lower(ltrim(trim(a.twitter_handle), '@'))";
  const rows = await withCompanies((c) =>
    d
      .prepare(
        `SELECT ${pubCols(c)}, ${key} AS handle_key
       FROM attendees a ${c.join}
      WHERE a.twitter_handle IS NOT NULL AND ${key} IN (${handles.map(() => "?").join(",")})
      ORDER BY times_seen DESC, a.id ASC`,
      )
      .all(...handles),
  );
  const best = new Map();
  for (const row of rows) if (!best.has(row.handle_key)) best.set(row.handle_key, row);
  const people = await withEvents(d, [...best.values()]);
  const byHandle = new Map([...best.keys()].map((handle, i) => [handle, people[i]]));
  return handles.map((handle) => ({ handle, person: byHandle.get(handle) ?? null }));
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

// What one mcpConnections call may spend. The join this replaced grouped every
// pair who ever met, 34.6 million of them on 2026-12-26, with 18 rosters past
// 1,000 guests. On a pool built to production's attendance and roster sizes
// that day, these read about 410,000 D1 rows and rank 100 pairs in full; at 10
// times the pool they read 1.3 million and rank 25.
const CONNECTION_PEOPLE_MAX = 1_500;
const CONNECTION_MEETINGS_MAX = 30_000;
const CONNECTION_CHECKS_MAX = 1_000; // never below the tool's limit of 100 pairs, or level 1 stops being exact

// Finds the top pairs without meeting everyone at the largest events.
//
// Each person's events are numbered from their largest roster down (level), so
// the k-th largest event two people share is at level k or higher for both. A
// pair who share only events below level L for one of them therefore share at
// most L - 1, and a pair who meet n times at level L or higher share at most
// n + L - 1. The query takes the lowest L whose meetings fit the budget, counts
// the pairs who meet there most in full, and complete_from is the count no
// uncounted pair can reach. At L = 1 the meetings are the whole count, so the
// pairs left out are the ones that rank last. People too quiet to be read raise
// complete_from the same way.
const CONNECTIONS = `WITH person AS MATERIALIZED (
    SELECT attendee_id, COUNT(*) AS events FROM event_attendees
     GROUP BY attendee_id HAVING events >= ?1
     ORDER BY events DESC, attendee_id LIMIT ${CONNECTION_PEOPLE_MAX} + 1),
  reach AS MATERIALIZED (
    SELECT CASE WHEN COUNT(*) > ${CONNECTION_PEOPLE_MAX} THEN MIN(events) + 1 ELSE ?1 END AS events FROM person),
  seen AS (
    SELECT ea.event_id, ea.attendee_id, COUNT(*) OVER (PARTITION BY ea.event_id) AS guests
      FROM person CROSS JOIN event_attendees ea ON ea.attendee_id = person.attendee_id
     WHERE person.events >= (SELECT events FROM reach)),
  ranked AS MATERIALIZED (
    SELECT event_id, attendee_id,
           ROW_NUMBER() OVER (PARTITION BY attendee_id ORDER BY guests DESC, event_id) AS level
      FROM seen),
  roster AS (SELECT event_id, level, COUNT(*) AS people FROM ranked GROUP BY event_id, level),
  cost AS (
    SELECT level, SUM(SUM(people * (people - 1) / 2 + people * above)) OVER (ORDER BY level DESC) AS meetings
      FROM (SELECT level, people,
                   COALESCE(SUM(people) OVER (PARTITION BY event_id ORDER BY level DESC
                     ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING), 0) AS above
              FROM roster)
     GROUP BY level),
  cut AS MATERIALIZED (
    SELECT COALESCE(MIN(level) FILTER (WHERE meetings <= ${CONNECTION_MEETINGS_MAX}), MAX(level) + 1, 1) AS level FROM cost),
  near AS MATERIALIZED (SELECT event_id, attendee_id FROM ranked WHERE level >= (SELECT level FROM cut)),
  met AS MATERIALIZED (
    SELECT a.attendee_id AS id1, b.attendee_id AS id2, COUNT(*) AS meetings
      FROM near a JOIN near b ON b.event_id = a.event_id AND b.attendee_id > a.attendee_id
     GROUP BY a.attendee_id, b.attendee_id
     ORDER BY meetings DESC, id1, id2 LIMIT ${CONNECTION_CHECKS_MAX} + 1),
  bound AS MATERIALIZED (
    SELECT MAX((SELECT events FROM reach),
               (SELECT level FROM cut)
               + CASE WHEN COUNT(*) > ${CONNECTION_CHECKS_MAX} AND (SELECT level FROM cut) > 1 THEN MIN(meetings) ELSE 0 END) AS complete_from
      FROM met),
  top AS MATERIALIZED (
    SELECT id1, id2,
           (SELECT COUNT(*) FROM event_attendees x
              CROSS JOIN event_attendees y ON y.event_id = x.event_id AND y.attendee_id = met.id2
             WHERE x.attendee_id = met.id1) AS shared
      FROM met WHERE shared >= ?1 ORDER BY shared DESC, id1, id2 LIMIT ?2)
  SELECT bound.complete_from, top.id1, top.id2, top.shared,
         (SELECT GROUP_CONCAT(e.name, '|||' ORDER BY e.start_at, e.id)
            FROM event_attendees x
            CROSS JOIN event_attendees y ON y.event_id = x.event_id AND y.attendee_id = top.id2
            CROSS JOIN events e ON e.id = x.event_id
           WHERE x.attendee_id = top.id1) AS shared_names
    FROM bound LEFT JOIN top ON TRUE
   ORDER BY top.shared DESC, top.id1, top.id2`;

// the tightest co-attendance pairs pool-wide (who's seeing who).
//
// The list is always every pair at its min_shared, up to the limit. When the
// budget can't rank pairs down to the count asked for, min_shared comes back
// higher and min_shared_requested holds what was asked.
async function mcpConnections(d, minShared: number, limit: number) {
  const read = await d.prepare(CONNECTIONS).all(minShared, limit);
  const completeFrom = Number(read[0].complete_from);
  const ranked = read.filter((r) => r.id1 !== null);
  const complete = completeFrom <= minShared || (ranked.length === limit && Number(ranked[limit - 1].shared) >= completeFrom);
  const rows = complete ? ranked : ranked.filter((r) => Number(r.shared) >= completeFrom);

  // One JSON parameter: 100 pairs can name 200 people, and D1 binds at most 100.
  const ids = JSON.stringify([...new Set(rows.flatMap((r) => [r.id1, r.id2]))]);
  const people = rows.length
    ? await withCompanies((c) =>
        d.prepare(`SELECT a.id, a.name, ${c.company}, en.role FROM attendees a ${c.join} WHERE a.id IN (SELECT value FROM json_each(?))`).all(ids),
      )
    : [];
  const byId = new Map(people.map((p) => [p.id, { name: p.name, role: p.role || null, company: p.company || null }]));
  const pairs = rows.map((r) => ({
    a: byId.get(r.id1) || { name: "?" },
    b: byId.get(r.id2) || { name: "?" },
    shared: Number(r.shared),
    shared_events: (r.shared_names || "").split("|||").filter(Boolean),
  }));
  return complete ? { min_shared: minShared, pairs } : { min_shared: completeFrom, min_shared_requested: minShared, pairs };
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
    name: "lookup_handles",
    annotations: { readOnlyHint: true },
    description:
      "Look up to 50 X handles at once. For each, returns the person who lists it on Luma (the most-seen one when two do) or null: role/company/socials and their events split into going_to and been_to. Handles match without case, with or without @ or an x.com URL; anything else comes back in invalid.",
    inputSchema: {
      type: "object",
      properties: {
        handles: {
          type: "array",
          items: { type: "string" },
          minItems: 1,
          maxItems: LOOKUP_HANDLES_MAX,
          description: 'X handles, e.g. ["@acme", "jane_doe"]',
        },
      },
      required: ["handles"],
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
      "The tightest co-attendance pairs in the whole pool (who's seeing who): pairs of people who keep turning up at the same events, with the shared count and the shared event names. The relationship graph's strongest edges. When there are too many pairs to rank down to the min_shared you asked for, min_shared comes back higher, with yours in min_shared_requested; the list is complete from the returned min_shared up.",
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

export async function mcpCallTool(d, name, args): Promise<McpToolResult> {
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
  if (name === "lookup_handles") {
    const listed: string[] = Array.isArray(args.handles) ? args.handles.map((h) => String(h)) : [];
    if (!listed.length || listed.length > LOOKUP_HANDLES_MAX) return { _error: `handles must list 1 to ${LOOKUP_HANDLES_MAX} X handles, got ${listed.length}` };
    const handles = [...new Set(listed.flatMap((h) => xHandle(h) ?? []))];
    const invalid = listed.filter((h) => xHandle(h) === null);
    const results = handles.length ? await mcpLookupHandles(d, handles) : [];
    return { requested: listed.length, matched: results.filter((r) => r.person).length, results, invalid };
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
    return mcpConnections(d, minShared, limit);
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
