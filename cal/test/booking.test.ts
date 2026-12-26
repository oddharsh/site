// cal's side of the booking store (src/booking.ts), against the real ledger: the
// Counter Durable Object that wrangler.test.toml binds, running in the
// harness's workerd, beside that Worker's real KV. What these cover is what
// booking.ts adds to ledger.ts: the one-time import from the pre-ledger KV
// keys, what reads answer until then, and refusing anything that is not the
// ledger's reply.
import { describe, it, expect, mock, beforeAll, beforeEach, afterAll } from "bun:test";
import { bootCal } from "./harness.ts";
import { bookSlot, decide, getBooking, LedgerUnavailable, listHeld, SEED_MAX } from "../src/booking.ts";
import { LEDGER_NAME } from "../src/ledger.ts";
import type { Booking } from "../src/booking.ts";
import type { CalEnv } from "./harness.ts";

let cal: Awaited<ReturnType<typeof bootCal>>;

let env: CalEnv;
beforeAll(async () => {
  cal = await bootCal();
  env = cal.env;
});
afterAll(() => cal.close());
// start each test with an empty KV and an empty, unseeded ledger.
beforeEach(() => cal.clearBookings());

const HOUR = 3600_000;
const soon = (offsetH = 48) => {
  const start = Date.now() + offsetH * HOUR;
  return { start, end: start + 30 * 60_000 };
};
const fields = (offsetH = 48): Omit<Booking, "id" | "status"> => ({
  created: Date.now(),
  name: "Test Requester",
  email: "test@example.dev",
  topic: "coffee",
  ...soon(offsetH),
});

// A booking as the code before the ledger left it in KV: the record plus a
// held: key whose value is its id.
async function legacy(id: string, status: Booking["status"], offsetH = 48) {
  const booking: Booking = { id, status, ...fields(offsetH) };
  await env.BOOKINGS.put(`booking:${id}`, JSON.stringify(booking));
  await env.BOOKINGS.put(`held:${booking.start}:${booking.end}`, id);
  return booking;
}

describe("the ledger through cal", () => {
  it("books a slot and reads it back by id", async () => {
    const answer = await bookSlot(env, fields());
    expect(answer.changed).toBe(true);
    expect(answer.booking?.id).toMatch(/^[0-9a-f]{32}$/); // UUID without hyphens; persisted ID format
    expect(await getBooking(env, answer.booking!.id)).toMatchObject({ name: "Test Requester", status: "pending" });
  });

  it("answers null for an unknown id once seeded", async () => {
    await bookSlot(env, fields());
    expect(await getBooking(env, "nope")).toBeNull();
  });

  it("lists a booked slot as held, and drops it on decline", async () => {
    const { booking } = await bookSlot(env, fields());
    expect(await listHeld(env)).toEqual([{ start: booking!.start, end: booking!.end }]);
    await decide(env, booking!.id, { from: "pending", to: "declined" });
    expect(await listHeld(env)).toEqual([]);
  });
});

describe("before and at the import", () => {
  it("reads bookings from KV but lists no held slots while the ledger is unseeded", async () => {
    await legacy("old1", "pending");
    const list = mock<CalEnv["BOOKINGS"]["list"]>((options) => env.BOOKINGS.list(options));
    const watched = { ...env, BOOKINGS: { ...env.BOOKINGS, list } };
    expect(await listHeld(watched)).toEqual([]);
    expect(list).toHaveBeenCalledTimes(0);
    expect(await getBooking(env, "old1")).toMatchObject({ id: "old1", status: "pending" });
    await bookSlot(watched, fields(72)); // the control: the import still lists, once
    expect(list).toHaveBeenCalledTimes(1);
  });

  it("imports the live KV bookings on the first write, so a new booking can't take their slot", async () => {
    const old = await legacy("old1", "confirmed");
    const clash = await bookSlot(env, { ...fields(), start: old.start, end: old.end });
    expect(clash).toEqual({ changed: false, why: "taken", booking: null });
    expect(await getBooking(env, "old1")).toMatchObject({ id: "old1", status: "confirmed", day: expect.any(String) });
    expect((await bookSlot(env, fields(72))).changed).toBe(true);
  });

  it("imports a pending booking that a host can still approve", async () => {
    await legacy("old1", "pending");
    expect(await decide(env, "old1", { from: "pending", to: "confirmed" })).toMatchObject({ changed: true, booking: { status: "confirmed" } });
  });

  it(`refuses to import more than ${SEED_MAX} bookings, and leaves the ledger unseeded`, async () => {
    for (let i = 0; i <= SEED_MAX; i++) await env.BOOKINGS.put(`held:${1e12 + i}:${1e12 + i + 1}`, `id${i}`);
    await expect(bookSlot(env, fields())).rejects.toThrow(`seed: ${SEED_MAX + 1} held slots is over SEED_MAX (${SEED_MAX})`);
    const held = await env.COUNTER.get(env.COUNTER.idFromName(LEDGER_NAME)).fetch("https://do/ledger/held", { method: "POST", body: "{}" });
    expect(await held.json()).toEqual({ ledger: 1, ok: false, error: "unseeded" });
  });
});

describe("a reply that is not the ledger's", () => {
  it("is LedgerUnavailable, never a booking", async () => {
    // What aadhar-counter's previous code answered every unknown path with.
    const odometer = { idFromName: (n) => n, get: () => ({ fetch: async () => Response.json({ n: 7 }) }) };
    await expect(bookSlot({ ...env, COUNTER: odometer }, fields())).rejects.toBeInstanceOf(LedgerUnavailable);
    await expect(listHeld({ ...env, COUNTER: odometer })).rejects.toBeInstanceOf(LedgerUnavailable);
  });

  it("is LedgerUnavailable when nothing is bound", async () => {
    await expect(listHeld({ ...env, COUNTER: undefined })).rejects.toThrow("no COUNTER binding");
    expect(await listHeld(env)).toEqual([]);
  });
});

describe("the harness between tests", () => {
  // KV's list() answers at most 1000 keys a page, so a pool of 1001 needs a
  // second page. Each test starts from what clearBookings leaves.
  it("clearBookings empties a pool that spans two list pages", async () => {
    const names = Array.from({ length: 1001 }, (_, i) => `booking:${String(i).padStart(4, "0")}`);
    for (let i = 0; i < names.length; i += 50) {
      await Promise.all(names.slice(i, i + 50).map((name) => env.BOOKINGS.put(name, "{}")));
    }
    const first = await env.BOOKINGS.list();
    expect(first.keys.length).toBe(1000);
    expect(first.list_complete).toBe(false);

    await cal.clearBookings();

    const after = await env.BOOKINGS.list();
    expect(after.keys).toEqual([]);
    expect(after.list_complete).toBe(true);
  });
});
