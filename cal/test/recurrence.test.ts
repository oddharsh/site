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

type Event = { start: string; end: string; rule: string; tzid?: string; exdate?: string };
const vevent = ({ start, end, rule, tzid = TZ, exdate }: Event) =>
  [
    "BEGIN:VEVENT",
    `DTSTART;TZID=${tzid}:${start}`,
    `DTEND;TZID=${tzid}:${end}`,
    `RRULE:${rule}`,
    ...(exdate ? [`EXDATE;TZID=${tzid}:${exdate}`] : []),
    "END:VEVENT",
  ].join("\r\n");

async function busyStarts(...events: Event[]): Promise<string[]> {
  const ics = ["BEGIN:VCALENDAR", ...events.map(vevent), "END:VCALENDAR", ""].join("\r\n");
  fetchRoutes = routeFetch({ [ICAL_URL]: () => new Response(ics, { status: 200 }) });
  const result = await fetchBusySWR({ ICAL_URL }, null);
  expect(result.ok).toBe(true);
  return result.busy.map((b) => new Date(b.start).toISOString()).sort();
}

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
// A wall time read as UTC, to its instant: the offset at that reading, the same
// rule parseICSDate applies to DTSTART.
const instant = (wall: number) => wall + (wall - wallParts(wall));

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
});
