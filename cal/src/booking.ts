// booking.ts: cal's side of the booking store.
//
// Every booking lives in the ledger (ledger.ts), one Durable Object instance on
// the COUNTER namespace. Each function below is ONE call to it, so a route
// decides from the ledger's answer and never from an earlier read of its own:
// `changed` says whether this request is the one that moved the booking, and
// only that request mails anyone.

import type { Interval } from "./availability.ts";
import { bookingKeys } from "./availability.ts";
import { isLedgerBooking, LEDGER_NAME, parseAnswer, parseIntervals } from "./ledger.ts";
import { asRecord } from "../../src/worker/lib/parse.ts";
import type { Answer, BOOKING_STATUSES, LedgerBooking, Limits, Reply, Slot } from "./ledger.ts";

// The booking record. cal/test/booking.test.ts types its fixtures against it,
// so `bun run typecheck` fails there if a field changes shape.
export type Booking = {
  id: string;
  name: string;
  email: string;
  topic: string;
  /** epoch ms */
  start: number;
  /** epoch ms */
  end: number;
  /** epoch ms */
  created: number;
  // A union rather than a string because the whole approve/decline flow turns on
  // it, and `expired` in particular is the value that makes a record unactionable.
  status: (typeof BOOKING_STATUSES)[number];
  /** epoch ms, set when the host decides */
  acted_at?: number;
  /** Where in NYC the REQUESTER is, in their own words. Free text on purpose:
   *  "west village", "bushwick", "midtown, near bryant park" are all answers a
   *  dropdown of neighbourhoods would have to either enumerate or lose. It is
   *  advisory input to the host, never rendered to a third party. */
  area?: string;
  /** The venue the HOST picks, once picked. Distinct from `area`: that one is
   *  the guest saying roughly where they are, this one is the address that goes
   *  on the calendar entry. Set by /update, which may run before OR after the
   *  invite goes out. */
  location?: string;
  /** RFC 5545 SEQUENCE. Absent means 0. Every /update bumps it, because a
   *  calendar client applies a same-UID REQUEST as an update ONLY when the
   *  sequence has advanced; re-sending at the same sequence is a no-op that
   *  looks exactly like a delivery failure. */
  sequence?: number;
};

/** The ledger could not answer: no binding, a failed call, or a reply that is
 *  not the ledger's (aadhar-counter mid-deploy on its previous code). Routes
 *  answer 503 and write nothing. */
export class LedgerUnavailable extends Error {}

// The ledger's reply, or null for anything else, parsed once here so the rest
// of this file trusts the type.
function asReply(value: unknown): Reply | null {
  const reply = asRecord(value);
  if (!reply || reply.ledger !== 1) return null;
  if (reply.ok === true) return { ledger: 1, ok: true, result: reply.result };
  if (reply.ok === false && (reply.error === "unseeded" || reply.error === "bad-request")) return { ledger: 1, ok: false, error: reply.error };
  return null;
}

async function call(env, op: string, body: unknown): Promise<Reply> {
  if (!env?.COUNTER) throw new LedgerUnavailable("no COUNTER binding");
  const stub = env.COUNTER.get(env.COUNTER.idFromName(LEDGER_NAME));
  let raw: unknown;
  try {
    const response = await stub.fetch(`https://do/ledger/${op}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    raw = await response.json();
  } catch (e) {
    throw new LedgerUnavailable(`ledger ${op}: ${e?.message || e}`);
  }
  const reply = asReply(raw);
  if (!reply) throw new LedgerUnavailable(`ledger ${op}: the reply is not the ledger's`);
  return reply;
}

// The op's result through the parser for its type. undefined means it did not
// parse, since null is a real answer to "get".
function result<T>(op: string, reply: Reply, parse: (value: unknown) => T | undefined): T {
  if (!reply.ok) throw new LedgerUnavailable(`ledger ${op}: ${reply.error}`);
  const parsed = parse(reply.result);
  if (parsed === undefined) throw new LedgerUnavailable(`ledger ${op}: the result is not that op's`);
  return parsed;
}

// aadhar-counter deploys on its own, 2 to 3 minutes after the site (3 releases
// on 2026-12-26). Its code before 2026-12-27 answers "unseeded" until it's sent
// the bookings KV held, and KV held none. Delete this, its 2 uses and "unseeded"
// in Reply once that Worker has deployed.
const unseeded = (reply: Reply) => !reply.ok && reply.error === "unseeded";

async function write(env, op: string, body: unknown): Promise<Answer> {
  let reply = await call(env, op, body);
  if (unseeded(reply)) {
    await call(env, "seed", { bookings: [] });
    reply = await call(env, op, body);
  }
  return result(op, reply, (value) => parseAnswer(value) ?? undefined);
}

const limitsOf = (env): Limits => ({ daily: +env.DAILY_LIMIT, weekly: +env.WEEKLY_LIMIT });
const pendingTtlMs = (env) => (+env.PENDING_TTL_DAYS || 7) * 86_400_000;
export const slotOf = (env, interval: Interval): Slot => ({
  start: interval.start,
  end: interval.end,
  ...bookingKeys(interval.start, env.HOST_TIMEZONE),
});
const ledgered = (env, booking: Booking): LedgerBooking => ({
  ...booking,
  ...slotOf(env, booking),
  expiresAt: booking.created + pendingTtlMs(env),
  updated: booking.created,
});

/** Take a slot for a new booking. The ledger re-checks the slot and the daily
 *  and weekly caps against every held booking, and refuses with `taken` or
 *  `cap` without writing. */
export async function bookSlot(env, fields: Omit<Booking, "id" | "status">): Promise<Answer> {
  const booking = ledgered(env, { id: crypto.randomUUID().replace(/-/g, ""), status: "pending", ...fields });
  return write(env, "book", { booking, limits: limitsOf(env) });
}

/** Move a booking from one status to another if it is still in `from`. */
export async function decide(env, id: string, move: { from: Booking["status"]; to: Booking["status"] }): Promise<Answer> {
  return write(env, "transition", { id, ...move });
}

/** Move a live booking onto another slot. `same-slot` means it is already there. */
export async function reschedule(env, id: string, slot: Interval): Promise<Answer> {
  return write(env, "reschedule", { target: { id, ...slotOf(env, slot) }, limits: limitsOf(env) });
}

/** Set the venue on a live booking. */
export async function setLocation(env, id: string, location: string): Promise<Answer> {
  return write(env, "locate", { id, location });
}

/** One booking, for rendering a page about it. */
export async function getBooking(env, id: string): Promise<Booking | null> {
  return result("get", await call(env, "get", { id }), (value) => (value === null ? null : isLedgerBooking(value) ? value : undefined));
}

/** Every held slot, for generateSlots. */
export async function listHeld(env): Promise<Interval[]> {
  const reply = await call(env, "held", {});
  if (unseeded(reply)) return [];
  return result("held", reply, (value) => parseIntervals(value) ?? undefined);
}
