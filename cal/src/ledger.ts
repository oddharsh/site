// cal/src/ledger.ts: every coffee booking, owned by one Durable Object instance.
//
// WHY ONE OWNER. Until 2026-11, a booking's state lived in three stores that
// could not commit together: the KV record, a KV `held:` key per slot, and a
// per-slot claim in the Counter Durable Object. Each route kept them in step by
// doing its writes in a careful order, and every race a TLA+ model found
// (cal/model/README.md) was two routes interleaving inside that order: an
// approve and a decline both winning `pending`, a reschedule writing back a
// record a decline had already retired, a retried expiry that never released
// its slot, two guests passing a daily cap of one. Here there is one record per
// booking, and a slot is held BECAUSE a live booking sits on it. Nothing else is
// stored that could disagree.
//
// The instance is the Counter class (counter/src/counter.ts) under the name
// LEDGER_NAME, the same way the slot claims shared it: a new class would be a
// Durable Object lifecycle change. A Durable Object runs one request at a time
// while its handler awaits only its own storage, so each operation below is
// atomic AS LONG AS IT AWAITS NOTHING BUT `storage`. A fetch, a KV read or a
// timer inside one would let the next request run between its read and its
// write, which is exactly the bug this file exists to remove. The calendar
// check, the mail and the KV import all happen in cal, outside the call.
//
// Pure over a storage interface, like reservation.ts was, so cal/test runs it
// against a Map with no runtime.

import type { Booking } from "./booking.ts";
import type { Interval } from "./availability.ts";
import { asNumber, asRecord, asText } from "../../src/worker/lib/parse.ts";

/** The instance every booking lives in. */
export const LEDGER_NAME = "coffee-ledger";

/** A booking as the ledger keeps it. `day` and `week` are the cap buckets in the
 *  host's timezone, which cal computes because this Worker has no timezone
 *  config. `expiresAt` is when a pending request stops holding its slot.
 *  `updated` is the last write, which retention counts from. */
export type LedgerBooking = Booking & { day: string; week: string; expiresAt: number; updated: number };

/** Every status a booking can hold; booking.ts derives Booking["status"] from it. */
export const BOOKING_STATUSES = ["pending", "confirmed", "declined", "expired", "cancelled"] as const;

export type Limits = { daily: number; weekly: number };
export type Slot = { start: number; end: number; day: string; week: string };

/** Why an operation changed nothing. Each is an answer the route renders, never
 *  an error. */
const UNCHANGED = ["missing", "exists", "status", "lapsed", "taken", "cap", "same-slot"] as const;
export type Unchanged = (typeof UNCHANGED)[number];
export type Answer = { changed: true; booking: LedgerBooking } | { changed: false; why: Unchanged; booking: LedgerBooking | null };

/** What the Durable Object's storage offers, narrowed to what this file uses. */
export type LedgerStorage = {
  get(key: string): Promise<unknown>;
  put(key: string, value: unknown): Promise<void>;
  delete(key: string): Promise<boolean>;
  list(options: { prefix: string }): Promise<Map<string, unknown>>;
};

// Storage outlives deploys, and cal reads the replies from a Durable Object
// that may still run its previous code, so both read their values back through
// these rather than trusting what an older write left.
const isString = (value: unknown) => value === "" || asText(value) !== null;
const isStatus = (value: unknown): value is Booking["status"] => BOOKING_STATUSES.some((status) => status === value);
const isUnchanged = (value: unknown): value is Unchanged => UNCHANGED.some((why) => why === value);

/** Is this a booking as write() stores it? Checks every field LedgerBooking names. */
export function isLedgerBooking(value: unknown): value is LedgerBooking {
  const r = asRecord(value);
  if (r === null) return false;
  const text = asText(r.id) !== null && isString(r.name) && isString(r.email) && isString(r.topic) && isString(r.day) && isString(r.week);
  const times = [r.start, r.end, r.created, r.expiresAt, r.updated].every((n) => asNumber(n) !== null);
  const optional =
    (r.acted_at === undefined || asNumber(r.acted_at) !== null) &&
    (r.sequence === undefined || asNumber(r.sequence) !== null) &&
    (r.area === undefined || isString(r.area)) &&
    (r.location === undefined || isString(r.location));
  return text && times && optional && isStatus(r.status);
}

/** An operation's Answer as serve() sent it, or null for anything else. */
export function parseAnswer(value: unknown): Answer | null {
  const r = asRecord(value);
  if (r === null) return null;
  if (r.changed === true) return isLedgerBooking(r.booking) ? { changed: true, booking: r.booking } : null;
  if (r.changed !== false || !isUnchanged(r.why)) return null;
  if (r.booking === null) return { changed: false, why: r.why, booking: null };
  return isLedgerBooking(r.booking) ? { changed: false, why: r.why, booking: r.booking } : null;
}

/** held()'s slots as serve() sent them, or null if any is not a slot. */
export function parseIntervals(value: unknown): Interval[] | null {
  if (!Array.isArray(value)) return null;
  const intervals: Interval[] = [];
  for (const item of value) {
    const r = asRecord(item);
    const start = asNumber(r?.start);
    const end = asNumber(r?.end);
    if (start === null || end === null) return null;
    intervals.push({ start, end });
  }
  return intervals;
}

const PREFIX = "b:";
const SEEDED = "seeded";
const key = (id: string) => `${PREFIX}${id}`;

/** A held slot kept counting toward the caps for a day after it ended, because
 *  that is when its KV `held:` key expired (booking.ts holdSlot before the
 *  ledger). Kept so the daily and weekly caps count exactly what they did. */
export const HOLD_TAIL_MS = 86_400_000;
/** Days a booking is kept after its last change. /privacy prints this number
 *  (src/worker/trust.ts), and a contract test holds the page to it. */
export const TTL_BOOKING_DAYS = 90;
export const RETAIN_MS = TTL_BOOKING_DAYS * 86_400_000;
/** At most this many expired records are deleted per write, so one call's cost
 *  is bounded however long the ledger went unswept. */
export const SWEEP_MAX = 50;

/** The status changes the routes may ask for. Anything else is a programmer
 *  error in cal, and the operation throws. */
const TRANSITIONS: Record<Booking["status"], Booking["status"][]> = {
  pending: ["confirmed", "declined"],
  confirmed: ["cancelled"],
  declined: [],
  expired: [],
  cancelled: [],
};

/** Whether a booking blocks its slot and counts toward the caps at `now`. */
export function holds(booking: LedgerBooking, now: number): boolean {
  if (booking.end + HOLD_TAIL_MS <= now) return false;
  if (booking.status === "confirmed") return true;
  if (booking.status === "pending") return booking.expiresAt > now;
  return false;
}

/** The booking as it stands at `now`. A pending request whose window has
 *  passed reads as expired. The status is derived on every read and never
 *  written, so no timer has to wake up to record it, and nothing can read a
 *  lapsed request as still pending. */
export function current(booking: LedgerBooking, now: number): LedgerBooking {
  if (booking.status === "pending" && booking.expiresAt <= now) return { ...booking, status: "expired" };
  return booking;
}

const isLive = (booking: LedgerBooking) => booking.status === "pending" || booking.status === "confirmed";

async function read(storage: LedgerStorage, id: string, now: number): Promise<LedgerBooking | null> {
  const stored = await storage.get(key(id));
  if (!stored) return null;
  if (!isLedgerBooking(stored)) throw new Error(`ledger: ${key(id)} holds a value that is not a booking`);
  return current(stored, now);
}

async function readAll(storage: LedgerStorage, now: number): Promise<LedgerBooking[]> {
  const stored = [...(await storage.list({ prefix: PREFIX })).entries()];
  return stored.map(([name, booking]) => {
    if (!isLedgerBooking(booking)) throw new Error(`ledger: ${name} holds a value that is not a booking`);
    return current(booking, now);
  });
}

async function write(storage: LedgerStorage, booking: LedgerBooking, now: number): Promise<LedgerBooking> {
  const stamped = { ...booking, updated: now };
  await storage.put(key(booking.id), stamped);
  return stamped;
}

// The one place a slot is judged free: no other held booking overlaps it, and
// the day and week it falls in are under their caps. generateSlots applies the
// same two rules to draw the list; this is the copy that decides.
function refusal(bookings: LedgerBooking[], slot: Slot, limits: Limits, now: number, selfId: string): "taken" | "cap" | null {
  let day = 0;
  let week = 0;
  for (const other of bookings) {
    if (other.id === selfId || !holds(other, now)) continue;
    if (other.start < slot.end && other.end > slot.start) return "taken";
    if (other.day === slot.day) day += 1;
    if (other.week === slot.week) week += 1;
  }
  if (day >= limits.daily || week >= limits.weekly) return "cap";
  return null;
}

async function sweep(storage: LedgerStorage, bookings: LedgerBooking[], now: number) {
  let deleted = 0;
  for (const old of bookings) {
    if (deleted >= SWEEP_MAX) break;
    if (old.updated + RETAIN_MS < now) {
      await storage.delete(key(old.id));
      deleted += 1;
    }
  }
}

/** Take a slot for a new booking, or refuse without writing. */
export async function book(storage: LedgerStorage, booking: LedgerBooking, limits: Limits, now: number): Promise<Answer> {
  const existing = await read(storage, booking.id, now);
  if (existing) return { changed: false, why: "exists", booking: existing };
  const bookings = await readAll(storage, now);
  const refused = refusal(bookings, booking, limits, now, booking.id);
  if (refused) return { changed: false, why: refused, booking: null };
  const written = await write(storage, { ...booking, status: "pending" }, now);
  await sweep(storage, bookings, now);
  return { changed: true, booking: written };
}

/** Move a booking from one status to another if it is still in `from`. A
 *  pending request past its window reads as expired (current), so it answers
 *  `status` to approve and decline alike. A pending request still inside its
 *  window whose slot ended more than HOLD_TAIL_MS ago holds nothing, so it can
 *  be declined but answers `lapsed` to approve. */
export async function transition(storage: LedgerStorage, move: { id: string; from: Booking["status"]; to: Booking["status"] }, now: number): Promise<Answer> {
  if (!TRANSITIONS[move.from].includes(move.to)) throw new Error(`ledger: ${move.from} -> ${move.to} is not a transition`);
  const booking = await read(storage, move.id, now);
  if (!booking) return { changed: false, why: "missing", booking: null };
  if (booking.status !== move.from) return { changed: false, why: "status", booking };
  if (move.to === "confirmed" && !holds(booking, now)) return { changed: false, why: "lapsed", booking };
  // RFC 5545: a withdrawal must carry a higher SEQUENCE than the invite it
  // supersedes, or a calendar client may ignore it (email.ts buildICS).
  const sequence = move.to === "cancelled" ? (booking.sequence ?? 0) + 1 : booking.sequence;
  return { changed: true, booking: await write(storage, { ...booking, status: move.to, acted_at: now, sequence }, now) };
}

/** Move a live booking onto another slot, judged like a new booking with itself
 *  left out. Asking for the slot it already has changes nothing, which is what
 *  makes a double-submitted reschedule harmless. */
export async function reschedule(storage: LedgerStorage, target: { id: string } & Slot, limits: Limits, now: number): Promise<Answer> {
  const booking = await read(storage, target.id, now);
  if (!booking) return { changed: false, why: "missing", booking: null };
  if (!isLive(booking)) return { changed: false, why: "status", booking };
  if (!holds(booking, now)) return { changed: false, why: "lapsed", booking };
  if (booking.start === target.start && booking.end === target.end) return { changed: false, why: "same-slot", booking };
  const refused = refusal(await readAll(storage, now), target, limits, now, booking.id);
  if (refused) return { changed: false, why: refused, booking };
  // Only a booking whose invite is out has a VEVENT to supersede; a pending one
  // still owes its first at SEQUENCE:0 (email.ts).
  const sequence = booking.status === "confirmed" ? (booking.sequence ?? 0) + 1 : booking.sequence;
  const moved = { ...booking, start: target.start, end: target.end, day: target.day, week: target.week, sequence };
  return { changed: true, booking: await write(storage, moved, now) };
}

/** Set the venue on a live booking. Same SEQUENCE rule as reschedule. */
export async function locate(storage: LedgerStorage, patch: { id: string; location: string }, now: number): Promise<Answer> {
  const booking = await read(storage, patch.id, now);
  if (!booking) return { changed: false, why: "missing", booking: null };
  if (!isLive(booking)) return { changed: false, why: "status", booking };
  const sequence = booking.status === "confirmed" ? (booking.sequence ?? 0) + 1 : booking.sequence;
  return { changed: true, booking: await write(storage, { ...booking, location: patch.location, sequence }, now) };
}

/** The held slots, for generateSlots. */
export async function held(storage: LedgerStorage, now: number) {
  return (await readAll(storage, now)).filter((b) => holds(b, now)).map((b) => ({ start: b.start, end: b.end }));
}

/** Load the bookings KV held before the ledger existed. Runs once: the first
 *  import marks the ledger seeded, and every later one is a no-op, so two cal
 *  requests that both found it unseeded cannot import twice. */
export async function seed(storage: LedgerStorage, bookings: LedgerBooking[], now: number): Promise<{ imported: number }> {
  if (await storage.get(SEEDED)) return { imported: 0 };
  let imported = 0;
  for (const booking of bookings) {
    if (await read(storage, booking.id, now)) continue;
    await write(storage, booking, now);
    imported += 1;
  }
  await storage.put(SEEDED, true);
  return { imported };
}

// ── the wire, which Counter answers at POST https://do/ledger/<op> ──────────────
// Every success carries `ledger: 1`, so cal can tell this file's answer from
// anything else the instance might say. During a deploy, aadhar-counter can
// run its previous code for up to 30s (counter/cloudflare.config.ts), and that code
// answered every unknown path with the visit counter's `{ n }`.

export type Reply = { ledger: 1; ok: true; result: unknown } | { ledger: 1; ok: false; error: "unseeded" | "bad-request" };

/** One operation, by name, from a parsed JSON body. */
export async function serve(storage: LedgerStorage, op: string, body: any, now: number): Promise<Reply> {
  const reply = (result: unknown): Reply => ({ ledger: 1, ok: true, result });
  if (op === "seed") return reply(await seed(storage, body.bookings, now));
  if (!(await storage.get(SEEDED))) return { ledger: 1, ok: false, error: "unseeded" };
  if (op === "get") return reply(await read(storage, body.id, now));
  if (op === "held") return reply(await held(storage, now));
  if (op === "book") return reply(await book(storage, body.booking, body.limits, now));
  if (op === "transition") return reply(await transition(storage, body, now));
  if (op === "reschedule") return reply(await reschedule(storage, body.target, body.limits, now));
  if (op === "locate") return reply(await locate(storage, body, now));
  return { ledger: 1, ok: false, error: "bad-request" };
}
