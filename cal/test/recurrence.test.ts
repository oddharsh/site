// Recurring calendar events, read the way a booking reads them: an ICS feed
// through fetchBusySWR. A recurrence that expands to the wrong instants opens
// a slot over a real meeting, so each case here names the meeting and the
// instant it must block.
//
// The clock is pinned to 2026-12-01 12:00 in New York, so the expansion window
// runs from 2026-11-29 to 2027-03-31.
import { afterEach, beforeEach, describe, expect, it, setSystemTime } from "bun:test";
import { fetchBusySWR, RRULE_HORIZON_DAYS } from "../src/availability.ts";
import { routeFetch } from "../../tools/lib/fetch-routes.ts";

const TZ = "America/New_York";
const NOW = Date.parse("2026-12-01T17:00:00Z");
const DAY = 86_400_000;
const ICAL_URL = "https://calendar.test/recurrence.ics";

let fetchRoutes: ReturnType<typeof routeFetch> | undefined;
beforeEach(() => setSystemTime(new Date(NOW)));
afterEach(() => {
  fetchRoutes?.[Symbol.dispose]();
  setSystemTime();
});

type Event = { start: string; end: string; rule?: string; tzid?: string; exdate?: string };
const vevent = ({ start, end, rule, tzid = TZ, exdate }: Event) =>
  [
    "BEGIN:VEVENT",
    `DTSTART${tzid ? ";TZID=" + tzid : ""}:${start}`,
    `DTEND${tzid ? ";TZID=" + tzid : ""}:${end}`,
    ...(rule ? [`RRULE:${rule}`] : []),
    ...(exdate ? [`EXDATE;TZID=${tzid}:${exdate}`] : []),
    "END:VEVENT",
  ].join("\r\n");

async function busyIntervals(...events: Event[]) {
  const ics = ["BEGIN:VCALENDAR", ...events.map(vevent), "END:VCALENDAR", ""].join("\r\n");
  fetchRoutes = routeFetch({ [ICAL_URL]: () => new Response(ics, { status: 200 }) });
  const result = await fetchBusySWR({ ICAL_URL }, null);
  expect(result.ok).toBe(true);
  return result.busy;
}

async function busyStarts(...events: Event[]): Promise<string[]> {
  return (await busyIntervals(...events)).map((b) => new Date(b.start).toISOString()).sort();
}

describe("a one-off meeting", () => {
  it("leaves the snapshot when the day it ended is more than 3 days back", async () => {
    const starts = await busyStarts(
      { start: "20261127T090000", end: "20261127T093000" },
      { start: "20261128T090000", end: "20261128T093000" },
      { start: "20261202T090000", end: "20261202T093000" },
    );
    expect(starts).toEqual(["2026-11-28T14:00:00.000Z", "2026-12-02T14:00:00.000Z"]);
  });
});

describe("a recurrence keeps blocking however long ago it began", () => {
  it("a daily 9:00 standup from 2025-06-01 blocks 9:00 tomorrow", async () => {
    const starts = await busyStarts({ start: "20250601T090000", end: "20250601T093000", rule: "FREQ=DAILY" });
    expect(starts).toContain("2026-12-02T14:00:00.000Z");
    // and every day of the window, not the tail a 400-instance budget left
    expect(starts.length).toBe(RRULE_HORIZON_DAYS + 2);
  });

  it("a Mon-Fri 9:00 standup from 2025-01-06 blocks Wednesday 9:00", async () => {
    const starts = await busyStarts({ start: "20250106T090000", end: "20250106T093000", rule: "FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR" });
    expect(starts).toContain("2026-12-02T14:00:00.000Z");
    expect(starts).not.toContain("2026-12-05T14:00:00.000Z"); // Saturday
  });

  it("COUNT still ends a series, counted from its first occurrence", async () => {
    // 10 days from 2026-11-25: the last is 2026-12-04.
    const starts = await busyStarts({ start: "20261125T090000", end: "20261125T093000", rule: "FREQ=DAILY;COUNT=10" });
    expect(starts).toContain("2026-12-04T14:00:00.000Z");
    expect(starts).not.toContain("2026-12-05T14:00:00.000Z");
  });

  it("COUNT on a BYDAY rule counts only the days the series held", async () => {
    // Starts Wednesday 2026-11-04, so its first week holds WE and FR only.
    // 10 occurrences: Nov 4, 6, 9, 11, 13, 16, 18, 20, 23, 25.
    const starts = await busyStarts({ start: "20261104T090000", end: "20261104T093000", rule: "FREQ=WEEKLY;BYDAY=MO,WE,FR;COUNT=10" });
    expect(starts).toEqual([]);
    const longer = await busyStarts({ start: "20261104T090000", end: "20261104T093000", rule: "FREQ=WEEKLY;BYDAY=MO,WE,FR;COUNT=12" });
    // 11th and 12th: Nov 27 (outside the window's Nov 29 start) and Nov 30.
    expect(longer).toEqual(["2026-11-30T14:00:00.000Z"]);
  });
});

describe("local calendar times on transition days", () => {
  it("resolves local starts and takes the first repeated hour", async () => {
    const starts = await busyStarts(
      { start: "20270314T033000", end: "20270314T043000" },
      { start: "20271107T033000", end: "20271107T043000" },
      { start: "20271107T013000", end: "20271107T023000" },
      { start: "20270328T023000", end: "20270328T030000", tzid: "Europe/London" },
    );
    expect(starts).toEqual(["2027-03-14T07:30:00.000Z", "2027-03-28T01:30:00.000Z", "2027-11-07T05:30:00.000Z", "2027-11-07T08:30:00.000Z"]);
  });

  it("resolves both ends across a gap and advances an explicit skipped time by the gap", async () => {
    const intervals = await busyIntervals(
      { start: "20270314T013000", end: "20270314T033000" },
      { start: "20270314T021500", end: "20270314T034500" },
      { start: "20271107T013000", end: "20271107T023000" },
    );
    expect(intervals).toEqual([
      { start: Date.parse("2027-03-14T06:30Z"), end: Date.parse("2027-03-14T07:30Z") },
      { start: Date.parse("2027-03-14T07:15Z"), end: Date.parse("2027-03-14T07:45Z") },
      { start: Date.parse("2027-11-07T05:30Z"), end: Date.parse("2027-11-07T07:30Z") },
    ]);
  });

  it("keeps the recurring clock time through spring and resolves EXDATE in the same zone", async () => {
    const starts = await busyStarts(
      { start: "20270313T033000", end: "20270313T040000", rule: "FREQ=DAILY;COUNT=3" },
      { start: "20270313T043000", end: "20270313T050000", rule: "FREQ=DAILY;COUNT=2", exdate: "20270314T043000" },
    );
    expect(starts).toEqual(["2027-03-13T08:30:00.000Z", "2027-03-13T09:30:00.000Z", "2027-03-14T07:30:00.000Z", "2027-03-15T07:30:00.000Z"]);
  });

  it("keeps floating and unknown zones on the UTC fallback", async () => {
    const starts = await busyStarts(
      { start: "20270314T033000", end: "20270314T040000", tzid: "Eastern Standard Time", rule: "FREQ=DAILY;COUNT=2" },
      { start: "20270314T043000", end: "20270314T050000", tzid: "" },
    );
    expect(starts).toEqual(["2027-03-14T03:30:00.000Z", "2027-03-14T04:30:00.000Z", "2027-03-15T03:30:00.000Z"]);
  });
});

describe("a recurrence keeps its local wall time across DST", () => {
  it("a weekly Tuesday 9:00 begun in July blocks 9:00 EST in December", async () => {
    const starts = await busyStarts({ start: "20260707T090000", end: "20260707T093000", rule: "FREQ=WEEKLY" });
    expect(starts).toContain("2026-12-08T14:00:00.000Z");
    expect(starts).not.toContain("2026-12-08T13:00:00.000Z");
  });

  it("a daily 9:00 begun in winter blocks 9:00 EDT after the spring change", async () => {
    // DST starts 2027-03-14; 9:00 EDT on 2027-03-15 is 13:00Z.
    const starts = await busyStarts({ start: "20251201T090000", end: "20251201T093000", rule: "FREQ=DAILY" });
    expect(starts).toContain("2027-03-15T13:00:00.000Z");
    expect(starts).not.toContain("2027-03-15T14:00:00.000Z");
  });

  it("BYDAY means the local weekday, so a Monday 21:00 stays on Monday", async () => {
    // Monday 2026-12-07 21:00 EST is 2026-12-08T02:00Z.
    const starts = await busyStarts({ start: "20261102T210000", end: "20261102T220000", rule: "FREQ=WEEKLY;BYDAY=MO" });
    expect(starts).toContain("2026-12-08T02:00:00.000Z");
    expect(starts).not.toContain("2026-12-07T02:00:00.000Z"); // Sunday 21:00
  });

  it("an EXDATE in local time still removes its occurrence", async () => {
    const starts = await busyStarts({ start: "20260707T090000", end: "20260707T093000", rule: "FREQ=WEEKLY", exdate: "20261208T090000" });
    expect(starts).not.toContain("2026-12-08T14:00:00.000Z");
    expect(starts).toContain("2026-12-15T14:00:00.000Z");
  });
});

describe("a monthly rule by weekday blocks that weekday", () => {
  it("the 2nd Tuesday, not the date the series began on", async () => {
    // Began 2026-01-13. Stepping by date blocked the 13th of every month.
    const starts = await busyStarts({ start: "20260113T140000", end: "20260113T150000", rule: "FREQ=MONTHLY;BYDAY=2TU" });
    expect(starts).toEqual(["2026-12-08T19:00:00.000Z", "2027-01-12T19:00:00.000Z", "2027-02-09T19:00:00.000Z", "2027-03-09T19:00:00.000Z"]);
  });

  it("the last Friday, counted from the end of the month", async () => {
    const starts = await busyStarts({ start: "20260130T100000", end: "20260130T110000", rule: "FREQ=MONTHLY;BYDAY=-1FR" });
    expect(starts).toEqual(["2026-12-25T15:00:00.000Z", "2027-01-29T15:00:00.000Z", "2027-02-26T15:00:00.000Z", "2027-03-26T14:00:00.000Z"]);
  });

  it("the last weekday of the month, spelled with BYSETPOS", async () => {
    const starts = await busyStarts({ start: "20260130T100000", end: "20260130T110000", rule: "FREQ=MONTHLY;BYDAY=MO,TU,WE,TH,FR;BYSETPOS=-1" });
    expect(starts).toEqual([
      "2026-11-30T15:00:00.000Z",
      "2026-12-31T15:00:00.000Z",
      "2027-01-29T15:00:00.000Z",
      "2027-02-26T15:00:00.000Z",
      "2027-03-31T14:00:00.000Z",
    ]);
  });

  it("a shape it can't expand keeps only the base occurrence", async () => {
    const event = { start: "20261211T140000", end: "20261211T150000" };
    for (const rule of ["FREQ=MONTHLY;BYDAY=FR;BYMONTHDAY=13", "FREQ=MONTHLY;BYDAY=FR;BYMONTH=12", "FREQ=MONTHLY;BYDAY=6FR"]) {
      expect(await busyStarts({ ...event, rule })).toEqual(["2026-12-11T19:00:00.000Z"]);
      fetchRoutes?.[Symbol.dispose]();
    }
  });
});

// ── differential: against a brute-force expander ──────────────────────────────
// The reference walks every local day from DTSTART with no fast-forward and no
// cap, so it shares none of expandEvent's arithmetic. Weeks start on Sunday,
// matching expandEvent's grouping for INTERVAL > 1 (RFC 5545's default WKST is
// Monday; neither side follows it, and this test does not judge that).
const WALL = new Intl.DateTimeFormat("en-US", {
  timeZone: TZ,
  hourCycle: "h23",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
});
const wallParts = (ms: number) => {
  const p = Object.fromEntries(WALL.formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
  return Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second);
};
// New York during the years sampled here has two possible offsets. Try
// the earlier instant first (including the repeated autumn hour). When
// neither matches in the spring gap, the pre-transition offset applies.
function instant(wall: number) {
  const daylight = wall + 4 * 3600000;
  return wallParts(daylight) === wall ? daylight : wall + 5 * 3600000;
}

function reference(startWall: number, rule: { freq: "DAILY" | "WEEKLY"; interval: number; byday?: number[]; count?: number }): string[] {
  const windowStart = NOW - 2 * DAY;
  const windowEnd = NOW + RRULE_HORIZON_DAYS * DAY;
  const weekSunday = startWall - new Date(startWall).getUTCDay() * DAY;
  const out: string[] = [];
  let n = 0;
  for (let wall = startWall; ; wall += DAY) {
    const at = instant(wall);
    if (at > windowEnd || (rule.count != null && n >= rule.count)) break;
    const days = Math.round((wall - startWall) / DAY);
    const week = Math.floor((wall - weekSunday) / (7 * DAY));
    const held =
      rule.freq === "DAILY"
        ? days % rule.interval === 0
        : rule.byday
          ? week % rule.interval === 0 && rule.byday.includes(new Date(wall).getUTCDay())
          : days % (7 * rule.interval) === 0;
    if (!held) continue;
    n += 1;
    if (at >= windowStart) out.push(new Date(at).toISOString());
  }
  return out.sort();
}

function generator(seed: number) {
  let a = seed >>> 0;
  return (n: number) => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return Math.floor((((t ^ (t >>> 14)) >>> 0) / 4294967296) * n);
  };
}

const DOWS = ["SU", "MO", "TU", "WE", "TH", "FR", "SA"];
const icsLocal = (wall: number) => new Date(wall).toISOString().replace(/[-:]/g, "").slice(0, 15);

describe("expansion agrees with a brute-force expander", () => {
  it("over 300 seeded daily and weekly rules begun up to 4 years back", async () => {
    let compared = 0;
    for (let seed = 1; seed <= 300; seed++) {
      const roll = generator(seed);
      const freq = roll(2) ? "WEEKLY" : "DAILY";
      const interval = 1 + roll(3);
      const byday = freq === "WEEKLY" && roll(2) ? [...new Set([roll(7), roll(7), roll(7)])].sort((a, b) => a - b) : undefined;
      const count = roll(4) ? undefined : 50 + roll(600);
      const startWall = Date.UTC(2023, 0, 1) + roll(1400) * DAY + roll(24) * 3_600_000 + roll(4) * 15 * 60_000;
      const parts = [
        `FREQ=${freq}`,
        `INTERVAL=${interval}`,
        ...(byday ? [`BYDAY=${byday.map((d) => DOWS[d]).join(",")}`] : []),
        ...(count ? [`COUNT=${count}`] : []),
      ];
      const got = await busyStarts({ start: icsLocal(startWall), end: icsLocal(startWall + 30 * 60_000), rule: parts.join(";") });
      const want = reference(startWall, { freq, interval, byday, count });
      if (JSON.stringify(got) !== JSON.stringify(want)) {
        const missing = want.filter((x) => !got.includes(x)).slice(0, 3);
        const extra = got.filter((x) => !want.includes(x)).slice(0, 3);
        throw new Error(
          `seed ${seed}: ${parts.join(";")} from ${icsLocal(startWall)}: ${got.length} blocks, want ${want.length}; missing ${missing.join(", ")}; extra ${extra.join(", ")}`,
        );
      }
      compared += want.length;
    }
    // The control on the generator: most rules must reach the window at all.
    expect(compared).toBeGreaterThan(5_000);
  });

  it("over 200 seeded monthly weekday rules begun up to 8 years back", async () => {
    let compared = 0;
    for (let seed = 1; seed <= 200; seed++) {
      const roll = generator(seed);
      const interval = 1 + roll(3);
      const picks = Array.from({ length: 1 + roll(3) }, () => ({ nth: [0, 1, 2, 3, 4, 5, -1, -2, -5][roll(9)], dow: roll(7) }));
      const count = roll(3) ? undefined : 20 + roll(150);
      const startWall = Date.UTC(2019, 0, 1) + roll(2850) * DAY + roll(24) * 3_600_000;
      const parts = [
        "FREQ=MONTHLY",
        `INTERVAL=${interval}`,
        `BYDAY=${picks.map((p) => (p.nth || "") + DOWS[p.dow]).join(",")}`,
        ...(count ? [`COUNT=${count}`] : []),
      ];
      const want: string[] = [];
      const first = new Date(startWall);
      let n = 0;
      for (let wall = startWall; instant(wall) <= NOW + RRULE_HORIZON_DAYS * DAY && (!count || n < count); wall += DAY) {
        const day = new Date(wall);
        const months = (day.getUTCFullYear() - first.getUTCFullYear()) * 12 + day.getUTCMonth() - first.getUTCMonth();
        // Which one of its weekday this is, from the front and from the back.
        const length = new Date(Date.UTC(day.getUTCFullYear(), day.getUTCMonth() + 1, 0)).getUTCDate();
        const front = Math.ceil(day.getUTCDate() / 7);
        const back = -Math.ceil((length - day.getUTCDate() + 1) / 7);
        if (months % interval !== 0 || !picks.some((p) => p.dow === day.getUTCDay() && [0, front, back].includes(p.nth))) continue;
        n += 1;
        if (instant(wall) >= NOW - 2 * DAY) want.push(new Date(instant(wall)).toISOString());
      }
      const got = await busyStarts({ start: icsLocal(startWall), end: icsLocal(startWall + 30 * 60_000), rule: parts.join(";") });
      fetchRoutes?.[Symbol.dispose]();
      expect({ seed, rule: parts.join(";"), starts: got }).toEqual({ seed, rule: parts.join(";"), starts: want.sort() });
      compared += want.length;
    }
    expect(compared).toBeGreaterThan(1_000);
  });
});
