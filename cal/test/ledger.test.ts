// cal/src/ledger.ts over a Map, with the clock passed in. The decisions only:
// cal/test/index.test.ts drives the same code through the real Counter Durable
// Object and the routes, races included.
import { describe, it, expect } from "bun:test";
import { book, current, held, HOLD_TAIL_MS, holds, locate, RETAIN_MS, reschedule, seed, serve, SWEEP_MAX, transition } from "../src/ledger.ts";
import type { LedgerBooking, LedgerStorage } from "../src/ledger.ts";

const NOW = Date.UTC(2026, 10, 30, 15); // Monday 2026-11-30, 10:00 in New York
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const LIMITS = { daily: 2, weekly: 5 };

function storage() {
  const map = new Map<string, unknown>();
  const api: LedgerStorage = {
    get: async (k) => structuredClone(map.get(k)),
    put: async (k, v) => {
      map.set(k, structuredClone(v));
    },
    delete: async (k) => map.delete(k),
    list: async ({ prefix }) => {
      const found = new Map<string, unknown>();
      for (const [k, v] of map) if (k.startsWith(prefix)) found.set(k, structuredClone(v));
      return found;
    },
  };
  return { api, map };
}

// A pending booking at `startH` hours after NOW, on 2026-12-01 unless `day` says.
const pending = (id: string, startH: number, over: Partial<LedgerBooking> = {}): LedgerBooking => ({
  id,
  name: "Dana",
  email: "dana@x.dev",
  topic: "hi",
  start: NOW + startH * HOUR,
  end: NOW + startH * HOUR + 30 * 60_000,
  created: NOW,
  status: "pending",
  day: "2026-12-01",
  week: "2026-W49",
  expiresAt: NOW + 7 * DAY,
  updated: NOW,
  ...over,
});

async function seeded() {
  const s = storage();
  await seed(s.api, [], NOW);
  return s;
}

describe("the wire", () => {
  it("refuses every operation but seed until the ledger is seeded", async () => {
    const { api } = storage();
    expect(await serve(api, "held", {}, NOW)).toEqual({ ledger: 1, ok: false, error: "unseeded" });
    expect(await serve(api, "seed", { bookings: [] }, NOW)).toEqual({ ledger: 1, ok: true, result: { imported: 0 } });
    expect(await serve(api, "held", {}, NOW)).toEqual({ ledger: 1, ok: true, result: [] });
  });

  it("answers an unknown operation as a bad request", async () => {
    const { api } = await seeded();
    expect(await serve(api, "wipe", {}, NOW)).toEqual({ ledger: 1, ok: false, error: "bad-request" });
  });
});

describe("book", () => {
  it("takes a free slot and refuses an overlapping one without writing it", async () => {
    const { api, map } = await seeded();
    expect((await book(api, pending("a", 24), LIMITS, NOW)).changed).toBe(true);
    expect(await book(api, pending("b", 24), LIMITS, NOW)).toEqual({ changed: false, why: "taken", booking: null });
    expect([...map.keys()].sort()).toEqual(["b:a", "seeded"]);
  });

  it("allows the daily cap and refuses one more on the same day, but not on another day", async () => {
    const { api } = await seeded();
    expect((await book(api, pending("a", 24), LIMITS, NOW)).changed).toBe(true);
    expect((await book(api, pending("b", 25), LIMITS, NOW)).changed).toBe(true);
    expect(await book(api, pending("c", 26), LIMITS, NOW)).toEqual({ changed: false, why: "cap", booking: null });
    expect((await book(api, pending("d", 48, { day: "2026-12-02" }), LIMITS, NOW)).changed).toBe(true);
  });

  it("refuses past the weekly cap", async () => {
    const { api } = await seeded();
    const weekly = { daily: 9, weekly: 1 };
    expect((await book(api, pending("a", 24), weekly, NOW)).changed).toBe(true);
    expect(await book(api, pending("b", 48, { day: "2026-12-02" }), weekly, NOW)).toEqual({ changed: false, why: "cap", booking: null });
  });

  it("answers a retry of the same id with the booking it already made", async () => {
    const { api } = await seeded();
    const first = await book(api, pending("a", 24), LIMITS, NOW);
    expect(await book(api, pending("a", 24), LIMITS, NOW + 1)).toEqual({ changed: false, why: "exists", booking: first.booking });
  });

  it(`deletes at most ${SWEEP_MAX} records past retention per write`, async () => {
    const { api, map } = await seeded();
    for (let i = 0; i <= SWEEP_MAX; i++) map.set(`b:old${i}`, pending(`old${i}`, -2000, { updated: NOW - RETAIN_MS - 1 }));
    map.set("b:recent", pending("recent", -2000, { updated: NOW - RETAIN_MS + 1 }));
    await book(api, pending("a", 24), LIMITS, NOW);
    expect([...map.keys()].filter((k) => k.startsWith("b:old"))).toHaveLength(1);
    expect(map.has("b:recent")).toBe(true);
  });
});

describe("holds", () => {
  it("counts a pending request until its window lapses", () => {
    const b = pending("a", 24 * 10);
    expect(holds(b, b.expiresAt - 1)).toBe(true);
    expect(holds(b, b.expiresAt)).toBe(false);
  });

  it("counts a confirmed coffee until a day after it ends", () => {
    const b = pending("a", 24, { status: "confirmed" });
    expect(holds(b, b.end + HOLD_TAIL_MS - 1)).toBe(true);
    expect(holds(b, b.end + HOLD_TAIL_MS)).toBe(false);
  });

  it("never counts a declined, expired or cancelled booking", () => {
    for (const status of ["declined", "expired", "cancelled"] as const) expect(holds(pending("a", 24, { status }), NOW)).toBe(false);
    expect(holds(pending("a", 24), NOW)).toBe(true);
  });
});

describe("current", () => {
  it("reads a pending request as expired from its expiresAt on, and leaves every other booking alone", () => {
    const b = pending("a", 24 * 10);
    expect(current(b, b.expiresAt - 1)).toEqual(b);
    expect(current(b, b.expiresAt)).toEqual({ ...b, status: "expired" });
    const confirmed = pending("a", 24 * 10, { status: "confirmed" });
    expect(current(confirmed, confirmed.expiresAt)).toEqual(confirmed);
  });

  it("answers reads with the derived status and never writes it", async () => {
    const { api, map } = await seeded();
    const { booking } = await book(api, pending("a", 24 * 10), LIMITS, NOW);
    const later = booking!.expiresAt;
    expect(await serve(api, "get", { id: "a" }, later)).toMatchObject({ ok: true, result: { status: "expired" } });
    expect(await serve(api, "get", { id: "a" }, later - 1)).toMatchObject({ ok: true, result: { status: "pending" } });
    await transition(api, { id: "a", from: "pending", to: "declined" }, later);
    expect(map.get("b:a")).toMatchObject({ status: "pending" });
  });
});

describe("transition", () => {
  it("lets exactly one of approve and decline move a pending booking", async () => {
    const { api } = await seeded();
    await book(api, pending("a", 24), LIMITS, NOW);
    const approved = await transition(api, { id: "a", from: "pending", to: "confirmed" }, NOW);
    const declined = await transition(api, { id: "a", from: "pending", to: "declined" }, NOW);
    expect(approved.changed).toBe(true);
    expect(declined).toMatchObject({ changed: false, why: "status", booking: { status: "confirmed" } });
  });

  // Until 2026-12 an expired request could still be declined, rescheduled or
  // given a venue in the moments before the Workflow wrote `expired`.
  it("refuses every move on a request past its window, answering with the expired booking", async () => {
    const { api } = await seeded();
    const { booking } = await book(api, pending("a", 24 * 10), LIMITS, NOW);
    const later = booking!.expiresAt;
    const expired = { changed: false, why: "status", booking: { status: "expired" } };
    expect(await transition(api, { id: "a", from: "pending", to: "confirmed" }, later)).toMatchObject(expired);
    expect(await transition(api, { id: "a", from: "pending", to: "declined" }, later)).toMatchObject(expired);
    expect(await locate(api, { id: "a", location: "Devoción" }, later)).toMatchObject(expired);
    const target = { id: "a", start: NOW + 26 * HOUR, end: NOW + 26 * HOUR + 30 * 60_000, day: "2026-12-01", week: "2026-W49" };
    expect(await reschedule(api, target, LIMITS, later)).toMatchObject(expired);
  });

  it("refuses to confirm a request whose slot ended a HOLD_TAIL_MS ago, but lets it be declined", async () => {
    const { api } = await seeded();
    const { booking } = await book(api, pending("a", 1), LIMITS, NOW);
    const after = booking!.end + HOLD_TAIL_MS;
    expect(after).toBeLessThan(booking!.expiresAt);
    expect(await transition(api, { id: "a", from: "pending", to: "confirmed" }, after)).toMatchObject({ changed: false, why: "lapsed" });
    expect(await transition(api, { id: "a", from: "pending", to: "declined" }, after)).toMatchObject({ changed: true, booking: { status: "declined" } });
  });

  it("throws on pending -> expired, which only the deleted Workflow asked for", async () => {
    const { api } = await seeded();
    await expect(transition(api, { id: "a", from: "pending", to: "expired" }, NOW)).rejects.toThrow("ledger: pending -> expired is not a transition");
  });

  it("frees the slot the moment it declines", async () => {
    const { api } = await seeded();
    await book(api, pending("a", 24), LIMITS, NOW);
    expect(await held(api, NOW)).toEqual([{ start: NOW + 24 * HOUR, end: NOW + 24 * HOUR + 30 * 60_000 }]);
    await transition(api, { id: "a", from: "pending", to: "declined" }, NOW);
    expect(await held(api, NOW)).toEqual([]);
  });

  it("bumps SEQUENCE on a cancel, so the withdrawal supersedes the invite", async () => {
    const { api } = await seeded();
    await book(api, pending("a", 24), LIMITS, NOW);
    await transition(api, { id: "a", from: "pending", to: "confirmed" }, NOW);
    expect((await transition(api, { id: "a", from: "confirmed", to: "cancelled" }, NOW)).booking).toMatchObject({ status: "cancelled", sequence: 1 });
  });

  it("throws on a move that is no transition at all", async () => {
    const { api } = await seeded();
    await expect(transition(api, { id: "a", from: "declined", to: "confirmed" }, NOW)).rejects.toThrow("ledger: declined -> confirmed is not a transition");
  });
});

describe("reschedule", () => {
  const target = (startH: number) => ({ id: "a", start: NOW + startH * HOUR, end: NOW + startH * HOUR + 30 * 60_000, day: "2026-12-01", week: "2026-W49" });

  it("moves a confirmed booking and bumps SEQUENCE; asking again for the same slot changes nothing", async () => {
    const { api } = await seeded();
    await book(api, pending("a", 24), LIMITS, NOW);
    await transition(api, { id: "a", from: "pending", to: "confirmed" }, NOW);
    expect((await reschedule(api, target(26), LIMITS, NOW)).booking).toMatchObject({ start: NOW + 26 * HOUR, sequence: 1 });
    expect(await reschedule(api, target(26), LIMITS, NOW)).toMatchObject({ changed: false, why: "same-slot", booking: { sequence: 1 } });
    expect(await held(api, NOW)).toEqual([{ start: NOW + 26 * HOUR, end: NOW + 26 * HOUR + 30 * 60_000 }]);
  });

  it("moves a pending booking without touching SEQUENCE, which its first invite still owes", async () => {
    const { api } = await seeded();
    await book(api, pending("a", 24), LIMITS, NOW);
    const moved = await reschedule(api, target(26), LIMITS, NOW);
    expect(moved.booking?.sequence).toBeUndefined();
    expect(moved.booking?.start).toBe(NOW + 26 * HOUR);
  });

  it("refuses a slot another booking holds", async () => {
    const { api } = await seeded();
    await book(api, pending("a", 24), LIMITS, NOW);
    await book(api, pending("b", 26), LIMITS, NOW);
    expect(await reschedule(api, target(26), LIMITS, NOW)).toMatchObject({ changed: false, why: "taken", booking: { start: NOW + 24 * HOUR } });
  });

  it("refuses to move a declined booking, which stays declined", async () => {
    const { api } = await seeded();
    await book(api, pending("a", 24), LIMITS, NOW);
    await transition(api, { id: "a", from: "pending", to: "declined" }, NOW);
    expect(await reschedule(api, target(26), LIMITS, NOW)).toMatchObject({
      changed: false,
      why: "status",
      booking: { status: "declined", start: NOW + 24 * HOUR },
    });
  });

  it("does not count the booking against itself when moving within a full day", async () => {
    const { api } = await seeded();
    const full = { daily: 1, weekly: 5 };
    await book(api, pending("a", 24), full, NOW);
    expect((await reschedule(api, target(26), full, NOW)).changed).toBe(true);
  });
});

describe("seed", () => {
  it("imports once; a second seed changes nothing", async () => {
    const { api } = storage();
    expect(await seed(api, [pending("a", 24)], NOW)).toEqual({ imported: 1 });
    expect(await seed(api, [pending("a", 24, { name: "Other" }), pending("b", 26)], NOW)).toEqual({ imported: 0 });
    expect(await serve(api, "get", { id: "a" }, NOW)).toMatchObject({ ok: true, result: { name: "Dana" } });
    expect(await serve(api, "get", { id: "b" }, NOW)).toEqual({ ledger: 1, ok: true, result: null });
  });
});
