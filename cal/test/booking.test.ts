// cal's side of the booking store (src/booking.ts), against the real ledger: the
// Counter Durable Object that wrangler.test.toml binds, running in the
// harness's workerd. What these cover is what booking.ts adds to ledger.ts:
// refusing anything that is not the ledger's reply.
import { describe, it, expect, beforeAll, beforeEach, afterAll } from "bun:test";
import { bootCal } from "./harness.ts";
import { bookSlot, decide, getBooking, LedgerUnavailable, listHeld } from "../src/booking.ts";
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
// start each test with an empty ledger.
beforeEach(() => cal.clearBookings());

const fields = (): Omit<Booking, "id" | "status"> => {
  const start = Date.now() + 48 * 3600_000;
  return { created: Date.now(), name: "Test Requester", email: "test@example.dev", topic: "coffee", start, end: start + 30 * 60_000 };
};

describe("the ledger through cal", () => {
  it("books a slot and reads it back by id", async () => {
    const answer = await bookSlot(env, fields());
    expect(answer.changed).toBe(true);
    expect(answer.booking?.id).toMatch(/^[0-9a-f]{32}$/); // UUID without hyphens; persisted ID format
    expect(await getBooking(env, answer.booking!.id)).toMatchObject({ name: "Test Requester", status: "pending" });
  });

  it("answers null for an unknown id, on an empty ledger and beside a booking", async () => {
    expect(await getBooking(env, "nope")).toBeNull();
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

// Goes with booking.ts unseeded().
describe("aadhar-counter still on its code before 2026-12-27", () => {
  it("lists nothing held without a write, then takes a booking", async () => {
    const ledger = env.COUNTER.get(env.COUNTER.idFromName(LEDGER_NAME));
    const ops: string[] = [];
    const fetch = async (url: string, init: { method: string; body: string }) => {
      const op = url.slice("https://do/ledger/".length);
      const refused = op !== "seed" && !ops.includes("seed");
      ops.push(op);
      if (op === "seed") return Response.json({ ledger: 1, ok: true, result: { imported: 0 } });
      return refused ? Response.json({ ledger: 1, ok: false, error: "unseeded" }) : ledger.fetch(url, init);
    };
    const before = { ...env, COUNTER: { idFromName: (name: string) => name, get: () => ({ fetch }) } };
    expect(await listHeld(before)).toEqual([]);
    expect((await bookSlot(before, fields())).changed).toBe(true);
    expect(await listHeld(before)).toHaveLength(1);
    expect(ops).toEqual(["held", "book", "seed", "book", "held"]);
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
