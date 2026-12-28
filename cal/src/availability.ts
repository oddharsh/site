// availability.ts: read the host's calendar as an ICS feed, compute free
// intervals within configured working hours, slice into bookable slots.
//
// ICS parsing here reads DTSTART / DTEND on VEVENT blocks to determine "busy",
// and EXPANDS recurring events (RRULE). Google/iCloud secret-ICS feeds emit a
// standing weekly meeting as ONE VEVENT carrying its RRULE, so reading only the
// first occurrence leaves every later week's slot bookable over a real meeting.
// FREQ=DAILY|WEEKLY|MONTHLY|YEARLY expand with INTERVAL, COUNT, UNTIL, BYDAY
// (weekly, and monthly with BYSETPOS) and EXDATE, out to RRULE_HORIZON_DAYS
// and capped at RRULE_MAX_INSTANCES per rule.
//
// Known deviations: occurrences step in UTC, so a recurrence across a DST
// boundary can land an hour off; unsupported RRULE shapes keep only the base
// occurrence; VTIMEZONE blocks are not expanded (TZID resolves through Intl).
// These limits can miss busy intervals; freshness checks do not correct them.

import { isCallable } from "../../src/worker/lib/parse.ts";
import { span } from "../../src/worker/lib/trace.ts";

// The one shape this module traffics in: a half-open span of unix-ms. Busy
// intervals from the feed, expanded recurrences, held coffee slots and generated
// slots are all this, which is why it is exported rather than repeated inline.
// Every accumulator below needs it explicitly, because an empty array literal
// infers `never[]` under strictNullChecks: TypeScript only lets an array evolve
// from its pushes while that flag is off.
export type Interval = { start: number; end: number };

// The last-good calendar snapshot as stored in KV. `busy` is optional because
// every reader already defaults it, and that default is load-bearing rather than
// defensive: an older deploy's entry may predate the field.
type BusySnapshot = { ts?: number; busy?: Interval[] };

// ── calendar snapshot (stale-while-revalidate) ──────────────────────────────
// The ICS upstream can be slow or briefly down. Answering [] on a failed fetch
// would make EVERY slot look free during an outage, a double-booking risk, and
// blocking on the fetch would gate the whole page on it. fetchBusySWR keeps the
// last-good PARSED busy[] in KV with a timestamp, caps the upstream fetch with a
// hard deadline, and falls back to the snapshot when the fetch fails. It returns
// freshness metadata so the booking path can fail CLOSED: never confirm a slot
// against a calendar we can't vouch for. The GET page, by contrast, renders
// happily from a stale snapshot.
export const BUSY_KEY = "cal:busy"; // KV: { busy:[{start,end}], ts }
export const CAL_FRESH_MS = 5 * 60_000; // snapshot is "fresh" under 5 min
// Hard cap on a blocking ICS fetch. Was 2 s until 2026-11-30: sampled traces had
// the feed answering in 1160, 1373 and 1716 ms, and one fetch that hit the cap
// made /coffee/availability.json answer 503 over an 18.5 min old snapshot (issue 1947).
export const CAL_DEADLINE_MS = 4_000;
export const BOOK_MAX_STALE_MS = 15 * 60_000; // booking refuses a calendar older than this

// returns { busy, ageMs, ok, source }. ok:false only when there is neither a live
// fetch nor any stored snapshot: that is the signal for the booking path to
// refuse. source is one of fresh | live | stale | none (the slots fragment also
// sends it as x-cal-source). Traced on `source`, the single most diagnostic value
// in this module, because a response header keeps no history of it.
//
// The case that matters is source:"none" with ok:false. That is the fail-closed
// branch: no fresh calendar, no live fetch, and no stored snapshot, so /book 503s
// rather than risk booking over a meeting it cannot see. Correct behavior, and
// otherwise silent to everyone but the guest who couldn't book. As a span
// attribute, "how often did booking refuse last week" is a query.
//
// Both catch blocks below swallow their reason by design (a KV blip and a dead
// ICS feed both just mean "fall back"). Each records the reason on the span
// first, so a week of source:"stale" can be traced to which of the two.
export async function fetchBusySWR(env, ctx, { allowStale = false } = {}) {
  return span("cal.busy", (s) => fetchBusySWRInner(env, ctx, allowStale, s), {
    "cal.allow_stale": allowStale,
  });
}

async function fetchBusySWRInner(env, ctx, allowStale, s) {
  const kv = env.BOOKINGS;
  const now = Date.now();
  let snap: BusySnapshot | null = null;
  try {
    snap = kv ? await kv.get(BUSY_KEY, "json") : null;
  } catch (e) {
    s.setAttribute("cal.snapshot_read_error", (e && e.message) || String(e));
  }
  // Read once into a local: `Number.isFinite` is not a type guard, so it cannot
  // narrow `snap.ts` away from `number | undefined` and the subtraction below
  // stays an error however the ternary is arranged. `!= null` does narrow, and
  // the pair keeps the original meaning (a missing OR non-finite stamp is not an
  // age, so both fall through to Infinity).
  const ts = snap?.ts;
  const age = ts != null && Number.isFinite(ts) ? now - ts : Infinity;
  // Infinity is not a valid attribute value and "no snapshot" is not an age.
  // Omitted rather than coerced, same discipline as the photo metadata.
  if (Number.isFinite(age)) s.setAttribute("cal.snapshot_age_ms", age);

  const done = (result) => {
    s.setAttribute("cal.source", result.source);
    s.setAttribute("cal.ok", result.ok);
    s.setAttribute("cal.busy_intervals", result.busy.length);
    // the booking path's own bar (BOOK_MAX_STALE_MS). A calendar that is servable
    // to the GET page but too old to book against is the interesting middle state.
    s.setAttribute("cal.bookable", result.ok && result.ageMs <= BOOK_MAX_STALE_MS);
    return result;
  };

  // fresh snapshot → serve it, skip the upstream entirely (no per-request writes)
  if (snap && age < CAL_FRESH_MS) return done({ busy: snap.busy || [], ageMs: age, ok: true, source: "fresh" });

  // The initial GET page may render from a last-good snapshot while the refresh
  // continues after the response. Booking and /slots callers leave this false:
  // they must still wait for a live calendar or fail closed.
  if (snap && allowStale) {
    // A null ctx is legitimate here (cal's own tests call with none).
    if (ctx && isCallable(ctx.waitUntil)) {
      // The whole refresh already belongs to waitUntil here, so let it await its
      // own KV write instead of registering a nested background task.
      ctx.waitUntil(span("cal.refresh_background", () => refreshBusy(env, null)).catch(() => {}));
    }
    return done({ busy: snap.busy || [], ageMs: age, ok: true, source: "stale" });
  }

  // stale or missing → refresh under a deadline
  try {
    const fresh = await span("cal.refresh", () => refreshBusy(env, ctx));
    return done({ busy: fresh.busy, ageMs: 0, ok: true, source: "live" });
  } catch (e) {
    // upstream slow/down → serve the last-good snapshot if we have one
    s.setAttribute("cal.refresh_error", (e && e.message) || String(e));
    if (snap) return done({ busy: snap.busy || [], ageMs: age, ok: true, source: "stale" });
    // THE fail-closed branch. ageMs stays Infinity in the returned object (its
    // callers compare against it), but the span records the state by name.
    s.setAttribute("cal.fail_closed", true);
    return done({ busy: [], ageMs: Infinity, ok: false, source: "none" });
  }
}

// Fetch + parse the ICS under a deadline, then persist the snapshot. The parsed
// intervals decide this response; the KV mirror only benefits the next request,
// so a real execution context keeps that write alive without adding its latency
// to this one. Callers without a context still await it, preserving the test and
// non-Worker fallback. Upstream failures still throw so fetchBusySWR can fall back.
async function refreshBusy(env, ctx) {
  const url = env.ICAL_URL;
  if (!url) throw new Error("no ICAL_URL");
  const r = await fetch(url, {
    cf: { cacheTtl: 300, cacheEverything: true }, // 5min edge cache in front of KV
    signal: AbortSignal.timeout(CAL_DEADLINE_MS),
  });
  if (!r.ok) throw new Error(`ICS ${r.status}`);
  const busy = parseICS(await r.text());
  const snap = { busy, ts: Date.now() };
  if (env.BOOKINGS) {
    const write = Promise.resolve(env.BOOKINGS.put(BUSY_KEY, JSON.stringify(snap))).catch(() => {});
    // cal MUST stay independently testable, so keep the narrow capability check
    // local instead of importing the site Worker's context helpers.
    // oxlint-disable-next-line no-restricted-syntax
    if (ctx && typeof ctx.waitUntil === "function") ctx.waitUntil(write);
    else await write;
  }
  return snap;
}

function parseICS(text) {
  // unfold ICS line continuations (lines beginning with whitespace continue
  // the previous one — RFC 5545 §3.1)
  const unfolded = text.replace(/\r?\n[ \t]/g, "");
  const lines = unfolded.split(/\r?\n/);

  const now = Date.now();
  const windowStart = now - 2 * 86_400_000; // catch an in-progress recurrence
  const windowEnd = now + RRULE_HORIZON_DAYS * 86_400_000;

  const busy: Interval[] = [];
  let inEvent = false;
  let dtstart, dtend, status, transp, rrule, exdates, tzid;

  for (const line of lines) {
    if (line === "BEGIN:VEVENT") {
      inEvent = true;
      dtstart = dtend = status = transp = rrule = tzid = undefined;
      exdates = new Set();
      continue;
    }
    if (line === "END:VEVENT") {
      // ignore cancelled events and events marked TRANSP:TRANSPARENT (free time)
      if (inEvent && dtstart && dtend && status !== "CANCELLED" && transp !== "TRANSPARENT") {
        for (const iv of expandEvent(dtstart, dtend, rrule, exdates, windowStart, windowEnd, tzid)) busy.push(iv);
      }
      inEvent = false;
      continue;
    }
    if (!inEvent) continue;

    // matches both "DTSTART:..." and "DTSTART;TZID=America/New_York:..."
    const m = /^([A-Z-]+)(;[^:]*)?:(.+)$/.exec(line);
    if (!m) continue;
    const [, key, params = "", value] = m;

    if (key === "DTSTART") {
      dtstart = parseICSDate(value, params);
      tzid = (/;TZID=([^:;,]+)/.exec(params) || [])[1];
    }
    if (key === "DTEND") dtend = parseICSDate(value, params);
    if (key === "STATUS") status = value;
    if (key === "TRANSP") transp = value;
    if (key === "RRULE") rrule = value;
    // EXDATE can carry several comma-separated values, and repeat across lines
    if (key === "EXDATE")
      for (const v of value.split(",")) {
        const t = parseICSDate(v, params);
        if (Number.isFinite(t)) exdates.add(t);
      }
  }
  return busy;
}

// how far out to expand recurrences, and a hard per-rule cap so a malformed RRULE
// cannot hang or blow memory. The horizon comfortably exceeds MAX_LOOKAHEAD_DAYS
// and is re-anchored to "now" on every snapshot refresh (fetchBusySWR).
export const RRULE_HORIZON_DAYS = 120;
export const RRULE_MAX_INSTANCES = 400;

const DOW = { SU: 0, MO: 1, TU: 2, WE: 3, TH: 4, FR: 5, SA: 6 };
const DAY_MS = 86_400_000;

function addMonthsUTC(ms, n) {
  const d = new Date(ms);
  d.setUTCMonth(d.getUTCMonth() + n);
  return d.getTime();
}
function addYearsUTC(ms, n) {
  const d = new Date(ms);
  d.setUTCFullYear(d.getUTCFullYear() + n);
  return d.getTime();
}

// Every start a monthly BYDAY rule holds in the month `monthStart` opens, in
// order: "2TU" is the 2nd Tuesday, "-1FR" the last Friday, a bare "MO" every
// Monday. BYSETPOS then keeps the numbered ones, from the end when negative.
type WeekdayPick = { nth: number; dow: number };
function monthlyStarts(monthStart: number, picks: WeekdayPick[], setpos: number[]): number[] {
  const first = new Date(monthStart);
  const length = new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + 1, 0)).getUTCDate();
  const days = new Set<number>();
  for (const { nth, dow } of picks) {
    const matches: number[] = [];
    for (let day = (dow - first.getUTCDay() + 7) % 7; day < length; day += 7) matches.push(day);
    // A month with only 4 Fridays holds no 5th one.
    const picked = nth ? [matches.at(nth > 0 ? nth - 1 : nth)] : matches;
    for (const day of picked) if (day !== undefined) days.add(day);
  }
  const sorted = [...days].sort((a, b) => a - b).map((day) => monthStart + day * DAY_MS);
  if (!setpos.length) return sorted;
  return sorted.filter((_, i) => setpos.includes(i + 1) || setpos.includes(i - sorted.length));
}

// Expand one VEVENT into busy intervals. A non-recurring event yields its single
// interval; a recurring one yields every occurrence whose START falls within
// [windowStart, windowEnd], each keeping the base DURATION, minus EXDATEs. An RRULE
// we cannot parse yields just the base occurrence — over-block, never under-block.
//
// A rule repeats in DTSTART's own zone (RFC 5545 §3.3.10): a 9:00 standup stays at
// 9:00 local across a DST change, and BYDAY names the local weekday. So the series
// is walked in wall time (`tzid`'s clock read as if it were UTC) and each
// occurrence turned back into an instant by the same offset rule parseICSDate
// applies to DTSTART. With no TZID (a UTC or floating DTSTART) wall time and
// instant are the same thing. Until 2026-12 the walk stepped instants, so a rule
// begun in summer blocked the wrong hour all winter.
function expandEvent(dtstart, dtend, rrule, exdates, windowStart, windowEnd, tzid?: string) {
  const dur = dtend > dtstart ? dtend - dtstart : 0;
  const iv = (start) => ({ start, end: start + dur });
  const ex = exdates || new Set();
  if (!rrule) return [iv(dtstart)];

  // An RRULE is a semicolon-separated bag of KEY=VALUE, so the keys are whatever
  // the calendar sent: FREQ, INTERVAL, COUNT, UNTIL, BYDAY and the rest.
  const R: Record<string, string> = {};
  for (const part of rrule.split(";")) {
    const i = part.indexOf("=");
    if (i > 0) R[part.slice(0, i).toUpperCase()] = part.slice(i + 1);
  }
  const freq = (R.FREQ || "").toUpperCase();
  const interval = Math.max(1, parseInt(R.INTERVAL, 10) || 1);
  const count = R.COUNT ? parseInt(R.COUNT, 10) : null;
  const until = R.UNTIL ? parseICSDate(R.UNTIL, "") : null;
  if (["DAILY", "WEEKLY", "MONTHLY", "YEARLY"].indexOf(freq) === -1) return [iv(dtstart)]; // unknown FREQ → base only

  const zone = tzid && Number.isFinite(icsZoneOffsetMinutes(dtstart, tzid)) ? tzid : null;
  const toWall = (ms) => (zone ? wallAsUtc(ms, zone) : ms);
  const toInstant = (wall) => (zone ? wall + icsZoneOffsetMinutes(wall, zone) * 60000 : wall);
  const startWall = toWall(dtstart);
  const windowStartWall = toWall(windowStart);

  const out: Interval[] = [];
  // n is the occurrence index from DTSTART, which COUNT is measured against, so
  // the fast-forwards below set it exactly. `steps` counts the occurrences walked
  // after the fast-forward, and only those spend RRULE_MAX_INSTANCES: until
  // 2026-12 the cap read n, so a daily meeting begun 400 days back blocked nothing.
  let n = 0;
  let steps = 0;
  // true once the series is exhausted (UNTIL / COUNT / cap / past the window)
  const stop = (start) => (until && start > until) || (count != null && n >= count) || steps >= RRULE_MAX_INSTANCES || start > windowEnd;
  const visit = (wall) => {
    const start = toInstant(wall);
    if (stop(start)) return false;
    if (!ex.has(start) && start >= windowStart) out.push(iv(start));
    n++;
    steps++;
    return true;
  };

  const byday = R.BYDAY
    ? R.BYDAY.split(",")
        .map((s) => DOW[s.trim().slice(-2).toUpperCase()])
        .filter((x) => x != null)
        .sort((a, b) => a - b)
    : null;

  if (freq === "WEEKLY" && byday && byday.length) {
    const weekSunday = startWall - new Date(startWall).getUTCDay() * DAY_MS; // whole-day shift keeps time-of-day
    // fast-forward whole blocks that end before the window, so a weekly meeting from
    // long ago doesn't walk every week since. n advances by the occurrences those
    // blocks held: every listed day, less the days of the first week before DTSTART.
    let block = 0;
    if (windowStartWall > weekSunday + 6 * DAY_MS) {
      block = Math.floor((windowStartWall - weekSunday) / (interval * 7 * DAY_MS));
      const before = byday.filter((dow) => weekSunday + dow * DAY_MS < startWall).length;
      n = block * byday.length - before;
    }
    for (; block < 100000; block++) {
      const weekBase = weekSunday + block * interval * 7 * DAY_MS;
      for (const dow of byday) {
        const occ = weekBase + dow * DAY_MS;
        if (occ < startWall) continue; // before the series actually starts
        if (!visit(occ)) return out;
      }
    }
    return out;
  }

  if (freq === "MONTHLY" && R.BYDAY) {
    const picks = R.BYDAY.split(",").flatMap((s): WeekdayPick[] => {
      const m = /^([+-]?[1-5])?(SU|MO|TU|WE|TH|FR|SA)$/i.exec(s.trim());
      return m ? [{ nth: +(m[1] || 0), dow: DOW[m[2].toUpperCase()] }] : [];
    });
    if (picks.length !== R.BYDAY.split(",").length || R.BYMONTHDAY || R.BYMONTH) return [iv(dtstart)];
    const setpos = R.BYSETPOS ? R.BYSETPOS.split(",").map(Number) : [];
    const begun = new Date(startWall);
    const timeOfDay = startWall - Date.UTC(begun.getUTCFullYear(), begun.getUTCMonth(), begun.getUTCDate());
    for (let month = 0; ; month += interval) {
      const monthStart = Date.UTC(begun.getUTCFullYear(), begun.getUTCMonth() + month, 1) + timeOfDay;
      // A rule can hold no day in any month (a 9th BYSETPOS), so the window ends the walk too.
      if (toInstant(monthStart) > windowEnd) return out;
      for (const occ of monthlyStarts(monthStart, picks, setpos)) {
        if (occ < startWall) continue;
        // Before the window an occurrence only counts toward COUNT, so an old
        // series can't spend RRULE_MAX_INSTANCES before it reaches today.
        if (occ < windowStartWall - DAY_MS && (count == null || n < count)) n++;
        else if (!visit(occ)) return out;
      }
    }
  }

  const stepMs = freq === "DAILY" ? interval * DAY_MS : freq === "WEEKLY" ? interval * 7 * DAY_MS : 0;
  const advance = (k) =>
    freq === "MONTHLY" ? addMonthsUTC(startWall, k * interval) : freq === "YEARLY" ? addYearsUTC(startWall, k * interval) : startWall + k * stepMs;
  // fast-forward arithmetic freqs into the window, so k is the exact occurrence
  // index (monthly/yearly steps are large, so from k=0 they reach the window in
  // well under the cap even from years back).
  let k = 0;
  if (stepMs && windowStartWall > startWall) k = Math.floor((windowStartWall - startWall) / stepMs);
  n = k;
  for (; ; k++) if (!visit(advance(k))) break;
  return out;
}

// parse "20260512T143000Z" or "20260512T143000" or "20260512" → unix-ms.
// a DTSTART;TZID=America/New_York:...  local time is resolved through Intl to
// the zone's offset at that instant (Google/iCloud "secret ICS" feeds emit
// exactly this shape for timed events). a bare floating time with no TZID and
// no Z is still treated as UTC — we can't know its zone, and that's the rare
// case for personal calendars. Slot generation (atLocalHour/tzOffsetMinutes)
// uses the same offset math, so a real 2:30pm event blocks the 2:30pm slot.
function parseICSDate(value, params = "") {
  // YYYYMMDD all-day events — treat as full UTC day
  if (/^\d{8}$/.test(value)) {
    const y = +value.slice(0, 4),
      m = +value.slice(4, 6) - 1,
      d = +value.slice(6, 8);
    return Date.UTC(y, m, d);
  }
  // YYYYMMDDTHHMMSSZ or YYYYMMDDTHHMMSS
  const m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z?)$/.exec(value);
  if (!m) return NaN;
  const [, Y, M, D, h, min, s, Z] = m;
  const ms = Date.UTC(+Y, +M - 1, +D, +h, +min, +s);
  if (Z) return ms; // explicit UTC — already correct
  // local time: shift by the TZID zone's offset at this instant. the wall clock
  // was read as if UTC, so adding the offset (positive = west of UTC) lands the
  // real instant: 14:30 in a UTC-4 zone becomes 18:30Z. NaN (floating or an
  // unknown TZID we can't resolve) falls back to reading the time as UTC.
  const tzid = (/;TZID=([^:;,]+)/.exec(params) || [])[1];
  const offMin = icsZoneOffsetMinutes(ms, tzid);
  return Number.isFinite(offMin) ? ms + offMin * 60000 : ms;
}

// offset (minutes, positive = west of UTC) of an IANA zone at a given instant.
// mirrors tzOffsetMinutes but tolerates a missing/invalid TZID (Windows-style
// zone names, junk) by returning NaN so the caller keeps the raw UTC value.
function icsZoneOffsetMinutes(ms, tzid) {
  if (!tzid) return NaN;
  try {
    return tzOffsetMinutes(new Date(ms), tzid);
  } catch {
    return NaN;
  }
}

// generate bookable slots from now+min_notice through max_lookahead.
//
// two distinct inputs, deliberately NOT merged:
//   busy     — the host's real calendar (free/busy ICS). ONLY used to filter
//              out overlapping slots. a packed calendar shrinks availability
//              but must never trip the booking caps below.
//   bookings — coffee bookings this system owns (pending + confirmed). these
//              block their own slot AND count toward DAILY/WEEKLY_LIMIT, which
//              cap how many *coffees* the host agrees to — not how many
//              meetings they already have.
//
// conflating the two was a real bug: counting every calendar event toward the
// daily limit zeroed out availability for anyone with a busy calendar.
// returns [{start, end}, ...] in unix-ms.
export function generateSlots(env, busy: Interval[], bookings: Interval[] = []) {
  const tz = env.HOST_TIMEZONE;
  const minNotice = +env.MIN_NOTICE_HOURS * 3600_000;
  const lookahead = +env.MAX_LOOKAHEAD_DAYS * 86400_000;
  const slotMin = +env.SLOT_MINUTES;
  const bufferMin = +env.BUFFER_MINUTES;
  const stepMs = (slotMin + bufferMin) * 60_000;
  const slotMs = slotMin * 60_000;
  const workStart = +env.WORKING_HOURS_START;
  const workEnd = +env.WORKING_HOURS_END;
  const workDays = new Set(env.WORKING_DAYS.split(",").map((n) => +n));

  const now = Date.now();
  const earliest = now + minNotice;
  const latest = now + lookahead;

  const dailyLimit = +env.DAILY_LIMIT;
  const weeklyLimit = +env.WEEKLY_LIMIT;

  // a slot is unbookable if it overlaps EITHER a real calendar event or an
  // existing coffee booking. limits, below, only count the coffee bookings.
  // Slots advance in time. Once an interval ends before a slot it can
  // never block a later one. The first remaining start decides overlap.
  const conflicts = [...busy, ...bookings].sort((a, b) => a.start - b.start);
  let nextConflict = 0;

  const slots: Interval[] = [];
  const dayCounts = {}; // YYYY-MM-DD → count of coffee bookings (pending+confirmed)
  const weekCounts = {}; // YYYY-WW → count

  for (const b of bookings) {
    const { day, week } = bookingKeys(b.start, tz);
    dayCounts[day] = (dayCounts[day] || 0) + 1;
    weekCounts[week] = (weekCounts[week] || 0) + 1;
  }

  const cursorDay = startOfDay(now, tz);
  for (let d = 0; d < +env.MAX_LOOKAHEAD_DAYS + 1; d++) {
    const dayStart = localDayAfter(cursorDay, d, tz);
    const parts = wallParts(dayStart, tz);
    const local = new Date(wallTime(parts));
    if (!workDays.has(local.getUTCDay())) continue;

    const dayKey = dateKey(parts);
    const weekKey = weekOf(local);
    if ((dayCounts[dayKey] || 0) >= dailyLimit) continue;
    if ((weekCounts[weekKey] || 0) >= weeklyLimit) continue;

    // local working hours on this day
    const dayHourMs = (h) => atLocalHour(dayStart, tz, h);
    let t = dayHourMs(workStart);
    const endOfWork = dayHourMs(workEnd);

    while (t + slotMs <= endOfWork) {
      const slotStart = t;
      const slotEnd = t + slotMs;
      t += stepMs;

      if (slotStart < earliest || slotEnd > latest) continue;
      while (nextConflict < conflicts.length && conflicts[nextConflict].end <= slotStart) nextConflict++;
      if (nextConflict < conflicts.length && conflicts[nextConflict].start < slotEnd) continue;
      slots.push({ start: slotStart, end: slotEnd });
    }
  }
  return slots;
}

// Time-zone helpers. Every one reads the wall clock through wallParts, which
// asks Temporal for the fields of an instant in a zone. They replaced one
// cached Intl.DateTimeFormat per zone read with formatToParts (2026-10-07: a
// fresh formatter per call made /coffee/availability.json the site's worst
// route at 16 ms cold). A differential run on 2026-12-19 compared the two over
// nine zones, every 37 minutes of 2026, each offset change minute by minute
// and 20,000 seeded instants per zone from 1970 to 2100, under bun 1.5.0 with
// TZ=UTC and TZ=America/Los_Angeles and node 26.15.1: 312,193 inputs, nine
// outputs each, one disagreement (a fractional ms, pinned in
// cal/test/availability.test.ts).
//
// The wall clock comes back as a Date.UTC instant so the UTC getters read its
// fields with no process zone in between: the old string-parsing code read an
// offset an hour wrong around the process's own DST change.
// The wall-clock fields of `ms` in `tz`: month is 1-based. Throws RangeError on
// an unknown zone; callers that tolerate junk TZIDs (icsZoneOffsetMinutes)
// catch it.
function wallParts(ms: number, tz: string) {
  // UTC needs no time-zone data. The UTC getters give whole seconds, as below.
  if (tz === "UTC") {
    const d = new Date(ms);
    return {
      year: d.getUTCFullYear(),
      month: d.getUTCMonth() + 1,
      day: d.getUTCDate(),
      hour: d.getUTCHours(),
      minute: d.getUTCMinutes(),
      second: d.getUTCSeconds(),
    };
  }
  // Date truncates a fractional ms toward zero; Temporal throws on one.
  const z = Temporal.Instant.fromEpochMilliseconds(Math.trunc(ms)).toZonedDateTimeISO(tz);
  return { year: z.year, month: z.month, day: z.day, hour: z.hour, minute: z.minute, second: z.second };
}
// The wall clock of `ms` in `tz`, encoded as if it were a UTC instant, so the
// UTC getters read its fields back and two of them subtract with no process
// zone in between.
function wallAsUtc(ms: number, tz: string): number {
  return wallTime(wallParts(ms, tz));
}
function wallTime(p: ReturnType<typeof wallParts>) {
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
}
const pad2 = (n: number) => String(n).padStart(2, "0");
function dateKey(p: ReturnType<typeof wallParts>) {
  return `${p.year}-${pad2(p.month)}-${pad2(p.day)}`;
}

// Use the same host clock for the availability limits and the booking ledger.
export function bookingKeys(ms: number, tz: string) {
  const parts = wallParts(ms, tz);
  return { day: dateKey(parts), week: weekOf(new Date(wallTime(parts))) };
}

export function ymd(ms, tz) {
  return dateKey(wallParts(ms, tz));
}
export function yw(ms, tz) {
  return weekOf(new Date(wallAsUtc(ms, tz)));
}

function weekOf(local: Date) {
  // Preserve the ledger's approximate ISO week, including the time of day.
  const year = local.getUTCFullYear();
  const onejan = new Date(Date.UTC(year, 0, 1));
  const week = Math.ceil(((local.getTime() - onejan.getTime()) / 86400000 + onejan.getUTCDay() + 1) / 7);
  return `${year}-W${week}`;
}
function dayOfWeek(ms, tz) {
  return new Date(wallAsUtc(ms, tz)).getUTCDay();
}
function startOfDay(ms, tz) {
  // local midnight, expressed as unix-ms
  return atLocalHour(Date.parse(ymd(ms, tz) + "T00:00:00Z"), tz, 0);
}
// Local midnight `days` calendar days after the local midnight `dayStartMs`. A
// fixed 24h step drifts an hour at each DST change: from 2026-10-24, nine steps
// land on 2026-11-01 23:00 EST, so dayOfWeek reads the day before the one
// atLocalHour (which takes the UTC date) builds slots on. A 14-day window hid
// Monday 2026-11-02 and offered Saturday 2026-11-07. Noon of the target day
// sits inside that day on either side of a change, so snap from there.
function localDayAfter(dayStartMs, days, tz) {
  return startOfDay(dayStartMs + days * 86400000 + 12 * 3600000, tz);
}
function atLocalHour(dayStartMs, tz, hour) {
  // return the unix-ms for `hour:00` local time on the day containing dayStartMs.
  // does the rough thing by adding hour*3600000 to a UTC midnight, then
  // correcting by the tz offset at that instant.
  const utcMidnight = new Date(dayStartMs).setUTCHours(0, 0, 0, 0);
  const wallTime = new Date(utcMidnight + hour * 3600000);
  const offsetMin = tzOffsetMinutes(wallTime, tz);
  return wallTime.getTime() + offsetMin * 60000;
}
// Test seam, never called by the worker: the helpers above are module-private,
// and the test pins them against known offsets and day boundaries.
export const TZ_HELPERS_FOR_TEST = {
  ymd,
  yw,
  dayOfWeek,
  startOfDay,
  localDayAfter,
  atLocalHour,
  tzOffsetMinutes,
  icsZoneOffsetMinutes,
};

function tzOffsetMinutes(date, tz) {
  // distance between UTC and local at this instant, in minutes (positive = west of UTC)
  const ms = date.getTime();
  return (wallAsUtc(ms, "UTC") - wallAsUtc(ms, tz)) / 60000;
}
