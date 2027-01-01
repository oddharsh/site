// generateSlots() (src/availability.ts), the core scheduling logic that turns
// "busy intervals + working-hours config" into bookable slots. generateSlots
// takes env as a plain argument, so we pass purpose-built config objects rather
// than the worker env; this keeps each invariant isolated and tz-explicit.
//
// It reads the real wall clock (Date.now()), so assertions are written as
// structural invariants relative to "now" rather than fixed timestamps — no
// fake timers, which were unreliable under the workers runtime and are not
// worth reintroducing on the host.
import { describe, it, expect, mock, afterEach, setSystemTime } from "bun:test";
import { bookingKeys, fetchBusySWR, generateSlots, CAL_FRESH_MS, TZ_HELPERS_FOR_TEST } from "../src/availability.ts";
import { routeFetch } from "../../tools/lib/fetch-routes.ts";

const TZ = "America/New_York";
const baseEnv = {
  HOST_TIMEZONE: TZ,
  WORKING_HOURS_START: "9",
  WORKING_HOURS_END: "18",
  WORKING_DAYS: "1,2,3,4,5", // mon–fri
  SLOT_MINUTES: "30",
  BUFFER_MINUTES: "15",
  MIN_NOTICE_HOURS: "24",
  MAX_LOOKAHEAD_DAYS: "14",
  DAILY_LIMIT: "3",
  WEEKLY_LIMIT: "5",
};

// local calendar day (YYYY-MM-DD) for an instant, in the host tz
const localDay = (ms) => new Date(ms).toLocaleDateString("en-CA", { timeZone: TZ });
// local weekday (0=Sun) + hour for an instant, in the host tz
const localParts = (ms) => {
  const p = new Intl.DateTimeFormat("en-US", {
    timeZone: TZ,
    weekday: "short",
    hour: "numeric",
    hour12: false,
  }).formatToParts(new Date(ms));
  const wk = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
  // `find` can miss, and the old `.value` on the result would have thrown a bare
  // TypeError naming neither the part nor the formatter. Both parts are requested
  // above, so a miss means Intl changed under us — worth saying so out loud.
  const part = (type) => {
    const hit = p.find((x) => x.type === type);
    if (!hit) throw new Error(`Intl.DateTimeFormat produced no "${type}" part for ${TZ}`);
    return hit.value;
  };
  return {
    dow: wk[part("weekday")],
    hour: +part("hour") % 24,
  };
};

let fetchRoutes: ReturnType<typeof routeFetch> | undefined;
afterEach(() => fetchRoutes?.[Symbol.dispose]());

describe("fetchBusySWR — stale GET behavior", () => {
  it("serves a stale snapshot immediately and refreshes in the background when allowed", async () => {
    const snapshot = { busy: [{ start: 100, end: 200 }], ts: Date.now() - CAL_FRESH_MS - 1 };
    const env = {
      BOOKINGS: {
        get: mock(async () => snapshot),
        put: mock(() => undefined),
      },
      ICAL_URL: "https://calendar.test/availability.ics",
    };
    const ctx = { waitUntil: mock((task) => undefined) };
    fetchRoutes = routeFetch({
      [env.ICAL_URL]: () => {
        throw new Error("calendar unavailable");
      },
    });

    const result = await fetchBusySWR(env, ctx, { allowStale: true });

    expect(result).toMatchObject({ busy: snapshot.busy, ok: true, source: "stale" });
    expect(result.ageMs).toBeGreaterThanOrEqual(CAL_FRESH_MS);
    expect(ctx.waitUntil).toHaveBeenCalledTimes(1);
    expect(env.BOOKINGS.put).not.toHaveBeenCalled();
  });

  it("still blocks on a stale snapshot for strict callers", async () => {
    const snapshot = { busy: [{ start: 100, end: 200 }], ts: Date.now() - CAL_FRESH_MS - 1 };
    const env = {
      BOOKINGS: {
        get: mock(async () => snapshot),
        put: mock(() => undefined),
      },
      ICAL_URL: "https://calendar.test/availability.ics",
    };
    fetchRoutes = routeFetch({
      [env.ICAL_URL]: () =>
        new Response("BEGIN:VCALENDAR\r\nEND:VCALENDAR\r\n", {
          status: 200,
          headers: { "content-type": "text/calendar" },
        }),
    });

    const result = await fetchBusySWR(env, null);

    expect(result).toMatchObject({ busy: [], ok: true, source: "live", ageMs: 0 });
    expect(env.BOOKINGS.put).toHaveBeenCalledTimes(1);
  });

  // parseICS reads all 3 as a calendar with nothing on it, which until
  // 2027-01-01 opened every working slot and overwrote the good snapshot.
  for (const [what, body] of [
    ["a login page", "<!doctype html><title>Sign in</title>"],
    ["an empty body", ""],
    ["a calendar cut off mid-event", "BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nDTSTART:20270104T150000Z\r\n"],
  ]) {
    it(`keeps the last good snapshot when the feed answers 200 with ${what}`, async () => {
      const snapshot = { busy: [{ start: 100, end: 200 }], ts: Date.now() - CAL_FRESH_MS - 1 };
      const env = {
        BOOKINGS: { get: mock(async (): Promise<typeof snapshot | null> => snapshot), put: mock(() => undefined) },
        ICAL_URL: "https://calendar.test/availability.ics",
      };
      fetchRoutes = routeFetch({ [env.ICAL_URL]: () => new Response(body, { status: 200 }) });

      expect(await fetchBusySWR(env, null)).toMatchObject({ busy: snapshot.busy, source: "stale" });
      expect(env.BOOKINGS.put).not.toHaveBeenCalled();

      // With nothing stored, booking is refused rather than offered blind.
      env.BOOKINGS.get = mock(async () => null);
      expect(await fetchBusySWR(env, null)).toMatchObject({ busy: [], ok: false, source: "none" });
    });
  }

  it("keeps a live snapshot write off the response path when a context can own it", async () => {
    let finishWrite;
    const write = new Promise((resolve) => {
      finishWrite = resolve;
    });
    const env = {
      BOOKINGS: {
        get: mock(async () => null),
        put: mock(() => write),
      },
      ICAL_URL: "https://calendar.test/availability.ics",
    };
    const ctx = { waitUntil: mock((task) => undefined) };
    fetchRoutes = routeFetch({ [env.ICAL_URL]: () => new Response("BEGIN:VCALENDAR\r\nEND:VCALENDAR\r\n", { status: 200 }) });

    const result = await fetchBusySWR(env, ctx);

    expect(result).toMatchObject({ busy: [], ok: true, source: "live", ageMs: 0 });
    expect(env.BOOKINGS.put).toHaveBeenCalledTimes(1);
    expect(ctx.waitUntil).toHaveBeenCalledTimes(1);
    const deferredWrite = ctx.waitUntil.mock.calls[0][0];
    finishWrite();
    await deferredWrite;
  });
});

describe("generateSlots — invariants", () => {
  it("produces slots that obey window, length, working days and hours", () => {
    const now = Date.now();
    const slots = generateSlots(baseEnv, []);
    expect(slots.length).toBeGreaterThan(0);

    const slotMs = 30 * 60_000;
    const earliest = now + 24 * 3600_000;
    const latest = now + 14 * 86400_000;

    for (const s of slots) {
      expect(s.end - s.start).toBe(slotMs); // exact slot length
      expect(s.start).toBeGreaterThanOrEqual(earliest); // min-notice respected
      expect(s.end).toBeLessThanOrEqual(latest); // lookahead respected
      const { dow, hour } = localParts(s.start);
      expect([1, 2, 3, 4, 5]).toContain(dow); // weekday only
      expect(hour).toBeGreaterThanOrEqual(9); // within working hours
      expect(hour).toBeLessThan(18);
    }
  });

  // The test above reads the real clock, so it only sees a DST change when
  // one falls inside the next 14 days. These pin the clock on both sides of
  // New York's 2026 fall-back and 2027 spring-forward.
  for (const pinned of ["2026-10-24T16:00:00Z", "2027-03-01T16:00:00Z"]) {
    it(`keeps weekday slots on weekdays across a DST change (now = ${pinned})`, () => {
      setSystemTime(new Date(pinned));
      try {
        const slots = generateSlots(baseEnv, []);
        const days = new Set(slots.map((s) => localDay(s.start)));
        for (const s of slots) expect([1, 2, 3, 4, 5]).toContain(localParts(s.start).dow);
        // every weekday in the window gets slots: Oct 26 to Nov 6, and Mar 2
        // to Mar 15, 10 weekdays each
        expect(days.size).toBe(10);
      } finally {
        setSystemTime();
      }
    });
  }

  it("offers the correct local hours after a spring change and east of UTC", () => {
    setSystemTime(new Date("2027-03-12T12:00:00Z"));
    try {
      const hours = { ...baseEnv, WORKING_DAYS: "0", WORKING_HOURS_START: "3", WORKING_HOURS_END: "4", MAX_LOOKAHEAD_DAYS: "3" };
      for (const [zone, expected] of [
        [TZ, "2027-03-14T07:00:00Z"],
        ["Asia/Kathmandu", "2027-03-13T21:15:00Z"],
      ]) {
        const slots = generateSlots({ ...hours, HOST_TIMEZONE: zone }, []);
        expect(slots.map((slot) => slot.start)).toEqual([Date.parse(expected)]);
      }
    } finally {
      setSystemTime();
    }
  });

  it("slots never overlap each other", () => {
    const slots = generateSlots(baseEnv, []).sort((a, b) => a.start - b.start);
    for (let i = 1; i < slots.length; i++) {
      expect(slots[i].start).toBeGreaterThanOrEqual(slots[i - 1].end);
    }
  });

  it("never offers a slot that overlaps a busy interval", () => {
    const free = generateSlots(baseEnv, []);
    const target = free[Math.floor(free.length / 2)];
    const busy = [{ start: target.start, end: target.end }];

    const after = generateSlots(baseEnv, busy);
    expect(after.find((s) => s.start === target.start)).toBeUndefined();
    for (const s of after) {
      expect(s.start < busy[0].end && s.end > busy[0].start).toBe(false);
    }
  });

  it("skips a whole day once DAILY_LIMIT coffee bookings land on it", () => {
    const free = generateSlots(baseEnv, []);
    const target = free[Math.floor(free.length / 2)];
    const day = localDay(target.start);
    // three BOOKINGS on that local day → dayCounts hits DAILY_LIMIT (3).
    // (bookings are the 3rd arg; busy calendar events must NOT count here.)
    const bookings = [0, 1, 2].map(() => ({ start: target.start, end: target.end }));

    const after = generateSlots(baseEnv, [], bookings);
    const sameDay = after.filter((s) => localDay(s.start) === day);
    expect(sameDay).toHaveLength(0);
  });

  it("a packed busy calendar shrinks but never zeroes availability", () => {
    // regression: busy events must NOT count toward DAILY/WEEKLY_LIMIT.
    // fill a day with far more than DAILY_LIMIT busy blocks; OTHER days stay open.
    const free = generateSlots(baseEnv, []);
    const target = free[Math.floor(free.length / 2)];
    const day = localDay(target.start);
    const busy = Array.from({ length: 10 }, () => ({ start: target.start, end: target.end }));

    const after = generateSlots(baseEnv, busy);
    expect(after.length).toBeGreaterThan(0); // not zeroed
    expect(after.find((s) => s.start === target.start)).toBeUndefined(); // that slot blocked
    expect(after.some((s) => localDay(s.start) !== day)).toBe(true); // other days survive
  });

  it("honors MIN_NOTICE_HOURS — a longer notice removes near-term slots", () => {
    const soon = generateSlots({ ...baseEnv, MIN_NOTICE_HOURS: "24" }, []);
    const later = generateSlots({ ...baseEnv, MIN_NOTICE_HOURS: "120" }, []); // +5 days
    expect(later.length).toBeLessThan(soon.length);
    expect(Math.min(...later.map((s) => s.start))).toBeGreaterThan(Math.min(...soon.map((s) => s.start)));
  });

  it("yields no slots when the working window is empty (start ≥ end)", () => {
    expect(generateSlots({ ...baseEnv, WORKING_HOURS_START: "18", WORKING_HOURS_END: "18" }, [])).toHaveLength(0);
  });
});

// The timezone helpers read the wall clock through Temporal (before 2026-12-19,
// one cached Intl.DateTimeFormat per zone; 2026-10-07: /coffee/availability.json
// cost 16 ms of CPU cold, the worst route on the site). These pin them against
// known values, so a change to how they read the wall clock cannot quietly move a
// slot by an hour at a DST change or put a booking on the wrong day.
describe("timezone helpers — known offsets and day boundaries", () => {
  const { ymd, dayOfWeek, startOfDay, localDayAfter, atLocalHour, tzOffsetMinutes, parseICSDate } = TZ_HELPERS_FOR_TEST;
  const at = (iso) => Date.parse(iso);
  const off = (iso, tz) => tzOffsetMinutes(new Date(at(iso)), tz);

  it("New York's offset on both sides of the 2026 transitions (positive = west of UTC)", () => {
    expect(off("2026-07-01T12:00:00Z", TZ)).toBe(240); // EDT
    expect(off("2026-12-01T12:00:00Z", TZ)).toBe(300); // EST
    expect(off("2026-03-08T06:30:00Z", TZ)).toBe(300); // DST starts at 07:00Z (02:00 EST)
    expect(off("2026-03-08T07:30:00Z", TZ)).toBe(240);
    expect(off("2026-11-01T05:30:00Z", TZ)).toBe(240); // DST ends at 06:00Z (02:00 EDT)
    expect(off("2026-11-01T06:30:00Z", TZ)).toBe(300);
  });

  it("half-hour and 45-minute zones, and UTC", () => {
    expect(off("2026-01-15T12:00:00Z", "Australia/Lord_Howe")).toBe(-660); // +11 in its summer
    expect(off("2026-07-15T12:00:00Z", "Australia/Lord_Howe")).toBe(-630); // +10:30, a 30-minute DST
    expect(off("2026-07-15T12:00:00Z", "Asia/Kathmandu")).toBe(-345);
    expect(off("2026-01-15T12:00:00Z", "America/St_Johns")).toBe(210);
    expect(off("2026-07-15T12:00:00Z", "UTC")).toBe(0);
  });

  it("the local day turns over at New York midnight, not UTC's", () => {
    expect(ymd(at("2026-10-07T03:59:59Z"), TZ)).toBe("2026-10-06");
    expect(ymd(at("2026-10-07T04:00:00Z"), TZ)).toBe("2026-10-07");
    expect(dayOfWeek(at("2026-10-07T03:59:59Z"), TZ)).toBe(2); // Tuesday
    expect(dayOfWeek(at("2026-10-07T04:00:00Z"), TZ)).toBe(3); // Wednesday
    // local midnight on the day DST ends is still EDT: 04:00Z
    expect(startOfDay(at("2026-11-01T15:00:00Z"), TZ)).toBe(at("2026-11-01T04:00:00Z"));
  });

  it("stepping whole days across the fall-back keeps local midnight and the weekday", () => {
    // Saturday 2026-10-24 at EDT midnight; DST ends Sunday 2026-11-01.
    const sat = at("2026-10-24T04:00:00Z");
    expect(localDayAfter(sat, 7, TZ)).toBe(at("2026-10-31T04:00:00Z")); // Sat, still EDT
    expect(localDayAfter(sat, 8, TZ)).toBe(at("2026-11-01T04:00:00Z")); // Sun, midnight is EDT
    expect(localDayAfter(sat, 9, TZ)).toBe(at("2026-11-02T05:00:00Z")); // Mon, EST
    expect(dayOfWeek(localDayAfter(sat, 9, TZ), TZ)).toBe(1);
    expect(dayOfWeek(localDayAfter(sat, 14, TZ), TZ)).toBe(6);
    // and across the spring-forward, Saturday 2026-03-07 at EST midnight
    expect(localDayAfter(at("2026-03-07T05:00:00Z"), 2, TZ)).toBe(at("2026-03-09T04:00:00Z"));
  });

  it("10:00 local is 10:00 on either side of a transition", () => {
    expect(atLocalHour(at("2026-03-06T00:00:00Z"), TZ, 10)).toBe(at("2026-03-06T15:00:00Z")); // Fri, EST
    expect(atLocalHour(at("2026-03-09T00:00:00Z"), TZ, 10)).toBe(at("2026-03-09T14:00:00Z")); // Mon, EDT
    expect(atLocalHour(at("2026-10-30T00:00:00Z"), TZ, 10)).toBe(at("2026-10-30T14:00:00Z")); // Fri, EDT
    expect(atLocalHour(at("2026-11-02T00:00:00Z"), TZ, 10)).toBe(at("2026-11-02T15:00:00Z")); // Mon, EST
  });

  it("uses UTC for floating or unknown TZIDs and honors explicit UTC", () => {
    const raw = at("2026-07-01T12:00:00Z");
    expect(parseICSDate("20260701T120000", ";TZID=Eastern Standard Time").instant).toBe(raw);
    expect(parseICSDate("20260701T120000").instant).toBe(raw);
    expect(parseICSDate("20260701T120000Z", ";TZID=" + TZ).instant).toBe(raw);
    expect(parseICSDate("20260701T120000", ";TZID=" + TZ).instant).toBe(raw + 240 * 60000);
  });
});

it("walks unsorted, overlapping and adjacent conflicts without mutating the calendars", () => {
  const slots = generateSlots(baseEnv, []);
  const busy = [
    { start: slots[11].start, end: slots[14].end },
    { start: slots[1].end, end: slots[3].start },
    { start: slots[12].start, end: slots[13].end },
    { start: slots[4].start, end: slots[6].start },
  ];
  const bookings = [slots[8], slots[7]];
  const original = structuredClone({ busy, bookings });
  const expected = slots.filter((slot) => ![...busy, ...bookings].some((other) => slot.start < other.end && slot.end > other.start));
  expect(generateSlots(baseEnv, busy, bookings)).toEqual(expected);
  expect({ busy, bookings }).toEqual(original);
});

it("uses the ledger's date and week keys across year and daylight-saving boundaries", () => {
  const { ymd, yw } = TZ_HELPERS_FOR_TEST;
  for (const tz of [TZ, "UTC", "Asia/Kathmandu"]) {
    for (const stamp of ["2026-01-01T00:10:00Z", "2026-03-08T07:00:00Z", "2026-11-01T06:00:00Z", "2026-12-31T23:59:59Z"]) {
      const ms = Date.parse(stamp);
      expect(bookingKeys(ms, tz)).toEqual({ day: ymd(ms, tz), week: yw(ms, tz) });
    }
  }
});

// The helpers read the wall clock through Temporal. Intl.DateTimeFormat, which
// they read before 2026-12-19, is the oracle: the 2026-12-19 differential
// (312,206 inputs, nine outputs each, bun and node, TZ=UTC and
// TZ=America/Los_Angeles) found one disagreement, a fractional ms, pinned below.
describe("timezone helpers agree with Intl.DateTimeFormat", () => {
  const { ymd, tzOffsetMinutes } = TZ_HELPERS_FOR_TEST;
  const intlWall = (ms: number, tz: string) => {
    const p = { year: 0, month: 0, day: 0, hour: 0, minute: 0, second: 0 };
    const f = new Intl.DateTimeFormat("en-US", {
      timeZone: tz,
      hourCycle: "h23",
      year: "numeric",
      month: "numeric",
      day: "numeric",
      hour: "numeric",
      minute: "numeric",
      second: "numeric",
    });
    for (const { type, value } of f.formatToParts(ms)) if (type in p) p[type] = +value;
    return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  };

  it("a fractional ms truncates toward zero, as Date does, at a local midnight", () => {
    expect(bookingKeys(Date.parse("2026-01-01T04:59:59.999Z") + 0.5, TZ)).toEqual({ day: "2025-12-31", week: "2025-W53" });
    expect(bookingKeys(Date.parse("2026-01-01T05:00:00.000Z"), TZ)).toEqual({ day: "2026-01-01", week: "2026-W1" });
    expect(bookingKeys(-0.5, TZ)).toEqual({ day: "1969-12-31", week: "1969-W53" });
  });

  it("seeded instants from 1970 to 2100 in nine zones", () => {
    const zones = [
      TZ,
      "America/Los_Angeles",
      "UTC",
      "Europe/London",
      "Asia/Kolkata",
      "Asia/Kathmandu",
      "America/St_Johns",
      "Australia/Lord_Howe",
      "Pacific/Chatham",
    ];
    let seed = 0x20261219;
    const next = () => ((seed = (Math.imul(seed ^ (seed >>> 15), 1 | seed) + 0x6d2b79f5) | 0), (seed >>> 0) / 2 ** 32);
    let checked = 0;
    for (const tz of zones) {
      for (let i = 0; i < 500; i++) {
        const ms = Math.floor(next() * 4102444800000);
        const wall = new Date(intlWall(ms, tz));
        const day = wall.toISOString().slice(0, 10);
        expect(ymd(ms, tz)).toBe(day);
        expect(tzOffsetMinutes(new Date(ms), tz)).toBe((intlWall(ms, "UTC") - wall.getTime()) / 60000);
        checked++;
      }
    }
    expect(checked).toBe(4500);
  });
});
