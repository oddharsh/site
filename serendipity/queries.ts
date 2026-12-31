import { COMPANY_MAX_P_NULL } from "./companies.ts";

// ── D1 access shim — keeps call sites as db.prepare(sql).all/get/run(...args) ─
const norm = (a) => a.map((v) => (v === undefined ? null : v));
export function db(env) {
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

const contributors = `(SELECT GROUP_CONCAT(label, char(31)) FROM (
               SELECT DISTINCT COALESCE(uc.label, 'unnamed-' || substr(ec.user_key,1,4)) AS label
                 FROM event_contributions ec
                 LEFT JOIN user_cookies uc ON uc.user_key = ec.user_key
                WHERE ec.event_id = e.id))`;
const rosterCounts = (ids) => `SELECT event_id,
              SUM(CASE WHEN is_host = 0 THEN 1 ELSE 0 END) AS attendee_count,
              SUM(CASE WHEN is_host = 1 THEN 1 ELSE 0 END) AS host_count
         FROM event_attendees
        WHERE event_id IN (${ids})
        GROUP BY event_id`;

export function queryEvents(d) {
  return d
    .prepare(
      `SELECT e.id, e.name, e.start_at, e.location, e.url, e.user_status,
      ${contributors} AS contributors FROM events e ORDER BY e.start_at ASC`,
    )
    .all();
}

// SQLite picks the dashboard's cards, so every read goes out at once and the list
// waits on the database once. Picking them in JavaScript took a second wait: 59 ms
// of a 233 ms first byte (p50 of 79 requests, the week to 2026-12-27).
// datetime() reads every start_at format, as in sync.ts. A date it can't read is
// neither upcoming nor past.
const isPast = "datetime(start_at) < datetime('now')";
const cards = (d, shown, order, ...args) =>
  d
    .prepare(
      `WITH shown AS MATERIALIZED (${shown})
       SELECT e.id, e.name, e.start_at, e.location, e.cover_url, e.user_status, ${contributors} AS contributors,
              counts.attendee_count, counts.host_count
         FROM shown JOIN events e ON e.id = shown.id
         LEFT JOIN (${rosterCounts("SELECT id FROM shown")}) counts ON counts.event_id = e.id
        ORDER BY going DESC, shown.start_at ${order}`,
    )
    .all(...args);

/** Every upcoming event. The raw compare lets start_at's index skip the rest. */
export function dashboardUpcoming(d) {
  return cards(
    d,
    `SELECT id, start_at, user_status = 'going' AS going FROM events
      WHERE start_at IS NULL OR (start_at >= date('now', '-1 day') AND datetime(start_at) >= datetime('now'))`,
    "ASC",
  );
}

/** The newest `cap` past events, RSVPs first. Each arm walks start_at's
 *  index and stops at the cap: 178 rows, where sorting on the RSVP reads all 750. */
export function dashboardPast(d, cap: number) {
  const newest = (rsvp) => `SELECT * FROM (SELECT id, start_at, user_status = 'going' AS going FROM events
      WHERE user_status ${rsvp} 'going' AND ${isPast} ORDER BY start_at DESC LIMIT ?1)`;
  return cards(d, `${newest("=")} UNION ALL ${newest("<>")} ORDER BY going DESC, start_at DESC LIMIT ?1`, "DESC", cap);
}

export function dashboardCounts(d) {
  return d.prepare(`SELECT COUNT(*) AS events, SUM(${isPast}) AS past FROM events`).get();
}

export async function readEventCounts(d, events) {
  if (!events.length) return new Map();
  const rows = await d.prepare(rosterCounts("SELECT value FROM json_each(?)")).all(JSON.stringify(events.map((e) => e.id)));
  return new Map(rows.map((row) => [row.event_id, row]));
}

export async function queryEvent(d, id) {
  return d.prepare(`SELECT id, name, description, start_at, end_at, location, url, ticket_key, user_status FROM events WHERE id = ?`).get(id);
}
export async function queryEventAttendees(d, id) {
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
export async function queryContributors(d, id) {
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
export async function countContributors(d) {
  const r = await d.prepare(`SELECT COUNT(*) AS n FROM user_cookies WHERE enabled = 1`).get();
  return r ? Number(r.n) : 0;
}

// Only MCP needs the stored tags. A database where event_tags does not exist
// yet degrades to "no tags" here instead of failing every read of the pool.
export async function queryEventTags(d) {
  try {
    const rows = await d.prepare(`SELECT event_id, topic, topic_confidence, format, format_confidence FROM event_tags`).all();
    return new Map(rows.map((r) => [r.event_id, r]));
  } catch {
    return new Map();
  }
}

export async function queryEventTag(d, id) {
  try {
    return await d.prepare(`SELECT topic, topic_confidence, format, format_confidence FROM event_tags WHERE event_id = ?`).get(id);
  } catch {
    return null;
  }
}
