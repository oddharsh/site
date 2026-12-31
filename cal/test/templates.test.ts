// slotLabels() (src/templates.ts) builds a slot listing's labels from
// Temporal's fields with English names, in place of Intl. The listing is the
// island body every visitor reads, so the strings must be the toLocale strings
// exactly: every 97 minutes of 2026, and
// six hours around each New York transition minute by minute, in the host
// zone, three others, and no zone at all (the runtime's default).
import { describe, it, expect } from "bun:test";
import { cancelPage, renderSlotList, slotLabels } from "../src/templates.ts";

const ZONES = ["America/New_York", "America/Los_Angeles", "Asia/Kolkata", "UTC", undefined];

const DAY: Intl.DateTimeFormatOptions = { weekday: "long", month: "long", day: "numeric" };

const TIME: Intl.DateTimeFormatOptions = { hour: "numeric", minute: "2-digit" };

function instants() {
  const out: any[] = [];
  for (let t = Date.UTC(2026, 0, 1); t < Date.UTC(2027, 0, 1); t += 97 * 60_000) out.push(t);
  // 2026-03-08 07:00Z and 2026-11-01 06:00Z are 2 a.m. New York, either side.
  for (const at of [Date.UTC(2026, 2, 8, 7), Date.UTC(2026, 10, 1, 6)]) {
    for (let t = at - 3 * 3_600_000; t <= at + 3 * 3_600_000; t += 60_000) out.push(t);
  }
  return out;
}

describe("slotLabels", () => {
  // One test per zone, because each toLocale call builds a formatter and all
  // five zones in one test took 2.2 s of cal's 5 s clock (2026-11-18).
  const ts = instants();
  for (const tz of ZONES) {
    it(`formats exactly what toLocaleDateString and toLocaleTimeString did in ${tz ?? "the default zone"}`, () => {
      let compared = 0;
      for (const t of ts) {
        const d = new Date(t);
        const l = slotLabels(t, tz);
        if (l.day !== d.toLocaleDateString("en-US", { timeZone: tz, ...DAY })) throw new Error(`day label differs at ${d.toISOString()} in ${tz}`);
        if (l.time !== d.toLocaleTimeString("en-US", { timeZone: tz, ...TIME })) throw new Error(`time label differs at ${d.toISOString()} in ${tz}`);
        compared++;
      }
      expect(compared).toBe(6141);
    });
  }

  // bun's Intl prints "Mon, Dec 21 at 9:00 AM" for this shape; workerd, which
  // serves the page, and node print a comma. A differential on 2026-12-19
  // matched workerd's Intl over 901,032 comparisons and node's over 2,080,518.
  it("writes the short label as workerd does, on both sides of noon and midnight", () => {
    const ny = "America/New_York";
    expect(slotLabels(Date.UTC(2026, 11, 21, 14), ny).short).toBe("Mon, Dec 21, 9:00 AM");
    expect(slotLabels(Date.UTC(2026, 11, 21, 17, 5), ny).short).toBe("Mon, Dec 21, 12:05 PM");
    expect(slotLabels(Date.UTC(2026, 11, 22, 5, 30), ny).short).toBe("Tue, Dec 22, 12:30 AM");
    expect(slotLabels(Date.UTC(2026, 8, 30, 23, 45), ny).short).toBe("Wed, Sep 30, 7:45 PM");
  });

  it("labels a listing by its host-zone day and time", () => {
    // 2026-11-02 14:00Z is Monday 9:00 AM in New York, the morning after DST ends.
    const start = Date.UTC(2026, 10, 2, 14);
    const html = renderSlotList({ slots: [{ start, end: start + 30 * 60_000 }] }, { HOST_TIMEZONE: "America/New_York" });
    const time = new Date(start).toLocaleTimeString("en-US", { timeZone: "America/New_York", ...TIME });
    expect(html).toContain(`<div class="xp-day-label">Monday, November 2</div>`);
    expect(html).toContain(`aria-label="Monday, November 2, ${time}"><span>${time}</span>`);
  });
});

// longWhen() writes the time in 9 mails and 5 host pages, and bookingBox() opens
// 6 host pages, so a wrong zone or a missed escape is wrong in all of them.
it("opens a host page with the guest's words escaped and the time in the host's zone", () => {
  const booking = { name: "<i>Ada</i>", email: "ada@x.dev", topic: "<b>", location: "1 & 2 St", start: Date.UTC(2026, 11, 30, 0) };
  for (const [HOST_TIMEZONE, when] of [
    ["America/New_York", "Tuesday, December 29 at 7:00 PM EST"],
    ["Asia/Kolkata", "Wednesday, December 30 at 5:30 AM GMT+5:30"],
  ]) {
    const html = cancelPage(booking, { HOST_TIMEZONE }, "/coffee/cancel", "sig");
    expect(html).toContain("<strong>&lt;i&gt;Ada&lt;/i&gt;</strong> &lt;ada@x.dev&gt;");
    expect(html).toContain(`<strong>${when}</strong>`);
    expect(html).toContain("at 1 &amp; 2 St</p>");
    expect(html).toContain("topic: &lt;b&gt;</p>");
  }
});
