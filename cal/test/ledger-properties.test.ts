// cal/src/ledger.ts under seeded random operation sequences, held to the
// safety properties cal/model/CoffeeLedger.tla proves for the design.
//
// The model proves the design and says nothing about this code: it treats each
// ledger operation as one atomic step and checks what those steps allow. This
// file runs the real operations over a Map, in random orders with a clock that
// jumps past pending windows and hold tails, and checks after every step:
//
//   OneHolderPerSlot  no two bookings that hold at `now` overlap
//   CapHeld           holders per day and per week stay within the limits
//   ForwardOnly       a status, as read at `now`, only moves along an edge
//                     (a pending request lapsing into expired is one)
//   NeverWritten      the ledger never stores `expired`; it is derived
//   SequenceGrows     SEQUENCE never falls, and a cancel raises it
//   NoSilentWrite     an answer of changed: false leaves storage as it was
//   AnswerIsStored    an answer of changed: true returns what was stored
//
// A failure prints its seed and the steps that led there; rerun one seed with
// LEDGER_SEED=<n>. The model's own bounds are 3 bookings and 2 slots; this
// runs up to 60 bookings over 9 slots on 3 days, so it reaches states the
// model can't.
import { describe, expect, it } from "bun:test";
import { book, current, holds, locate, reschedule, RETAIN_MS, seed, transition } from "../src/ledger.ts";
import type { Answer, LedgerBooking, LedgerStorage, Limits, Slot } from "../src/ledger.ts";
import type { Booking } from "../src/booking.ts";

const T0 = Date.UTC(2026, 11, 7, 15); // Monday 2026-12-07, 10:00 in New York
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const PENDING_MS = 3 * DAY;

const SEEDS = process.env.LEDGER_SEED ? [Number(process.env.LEDGER_SEED)] : Array.from({ length: 400 }, (_, i) => i + 1);
const STEPS = 60;
const STATUSES: Booking["status"][] = ["pending", "confirmed", "declined", "expired", "cancelled"];
// The status edges a booking may take as read, restated so the test can't
// inherit a wrong table from the code it checks. Routes ask for every edge but
// pending -> expired, which only the clock takes (ledger.ts current).
const EDGES: Record<Booking["status"], Booking["status"][]> = {
  pending: ["confirmed", "declined", "expired"],
  confirmed: ["cancelled"],
  declined: [],
  expired: [],
  cancelled: [],
};

// Slots follow the clock: on each of the next 3 days, two slots that overlap
// and a third that only touches the second, so "taken" and the caps both bind.
// Days 1 and 2 share a week with each other more often than not, and day 8
// never does. The day and week labels come from the slot's own start, the way
// booking.ts slotOf derives them, here in UTC.
const MINUTES_PAST_10 = [
  [0, 30],
  [15, 45],
  [45, 75],
] as const;
const DAYS = [1, 2, 8];
const WEEK = 7 * DAY;
const MONDAY = Date.UTC(2026, 11, 7);
function slotAt(now: number, dayOffset: number, minutes: (typeof MINUTES_PAST_10)[number]): Slot {
  const base = Math.floor(now / DAY) * DAY + dayOffset * DAY + 15 * HOUR;
  const start = base + minutes[0] * MINUTE;
  return { start, end: base + minutes[1] * MINUTE, day: new Date(start).toISOString().slice(0, 10), week: `W${Math.floor((start - MONDAY) / WEEK)}` };
}
// Clock jumps, mostly none: an hour, a day, past a pending window, past a hold tail.
const TICKS = [0, 0, 0, 0, HOUR, DAY, PENDING_MS + MINUTE, 10 * DAY];

// mulberry32: a seeded generator, so a failing run replays from its seed.
function generator(seed: number) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const pick = <T>(list: readonly T[]): T => list[Math.floor(next() * list.length)];
  return { pick };
}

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

/** The stored records, raw and as read at `now`. */
const bookings = (map: Map<string, unknown>, now: number) => {
  const stored = new Map<string, LedgerBooking>();
  const read = new Map<string, LedgerBooking>();
  for (const [k, v] of map) {
    if (!k.startsWith("b:")) continue;
    // SAFETY: every b: key in this map was written by ledger.ts as a LedgerBooking.
    const booking = v as LedgerBooking;
    stored.set(booking.id, booking);
    read.set(booking.id, current(booking, now));
  }
  return { stored, read };
};

function newBooking(id: string, slot: Slot, now: number): LedgerBooking {
  return { id, name: "Dana", email: "dana@x.dev", topic: "hi", status: "pending", created: now, expiresAt: now + PENDING_MS, updated: now, ...slot };
}

type Step = { op: string; run: (api: LedgerStorage, now: number) => Promise<Answer> };

function randomStep(rng: ReturnType<typeof generator>, limits: Limits, map: Map<string, unknown>, now: number, made: number): Step {
  const slot = slotAt(now, rng.pick(DAYS), rng.pick(MINUTES_PAST_10));
  const where = `${slot.day} +${(slot.start % DAY) / MINUTE - 900}m`;
  const known = [...bookings(map, now).read.values()];
  const kind = rng.pick(["book", "book", "book", "transition", "transition", "transition", "reschedule", "locate"] as const);
  // A fresh id for every booking; one step in 10 names an id nothing holds.
  if (kind === "book" || !known.length) {
    const id = `b${made}`;
    return { op: `book ${id} ${where}`, run: (api, at) => book(api, newBooking(id, slot, at), limits, at) };
  }
  const id = rng.pick([...known.map((b) => b.id), "nobody"]);
  if (kind === "reschedule") return { op: `reschedule ${id} -> ${where}`, run: (api, at) => reschedule(api, { id, ...slot }, limits, at) };
  if (kind === "locate") return { op: `locate ${id}`, run: (api, at) => locate(api, { id, location: "Cafe" }, at) };
  // Mostly the status the booking holds, as a route that read it would ask;
  // sometimes another, as a stale tab or a replayed link would.
  const actual = known.find((b) => b.id === id)?.status;
  const askable = STATUSES.filter((st) => EDGES[st].some((to) => to !== "expired"));
  const from = actual && askable.includes(actual) && rng.pick([true, true, true, false]) ? actual : rng.pick(askable);
  const to = rng.pick(EDGES[from].filter((st) => st !== "expired"));
  return { op: `transition ${id} ${from}->${to}`, run: (api, at) => transition(api, { id, from, to }, at) };
}

function overlap(a: { start: number; end: number }, b: { start: number; end: number }) {
  return a.start < b.end && a.end > b.start;
}

/** Every property that must hold of the stored bookings alone, at `now`. */
function stateProblems(all: Map<string, LedgerBooking>, limits: Limits, now: number): string[] {
  const problems: string[] = [];
  const holders = [...all.values()].filter((b) => holds(b, now));
  for (let i = 0; i < holders.length; i++) {
    for (let j = i + 1; j < holders.length; j++) {
      if (overlap(holders[i], holders[j])) problems.push(`OneHolderPerSlot: ${holders[i].id} and ${holders[j].id} both hold`);
    }
  }
  const count = (field: "day" | "week") => {
    const n = new Map<string, number>();
    for (const b of holders) n.set(b[field], (n.get(b[field]) ?? 0) + 1);
    return n;
  };
  for (const [day, n] of count("day")) if (n > limits.daily) problems.push(`CapHeld: ${n} holders on ${day}, daily limit ${limits.daily}`);
  for (const [week, n] of count("week")) if (n > limits.weekly) problems.push(`CapHeld: ${n} holders in ${week}, weekly limit ${limits.weekly}`);
  return problems;
}

/** Every property that relates one step's before and after. */
function stepProblems(before: ReturnType<typeof bookings>, after: ReturnType<typeof bookings>, answer: Answer, at: number): string[] {
  const problems: string[] = [];
  for (const [id, booking] of after.stored) if (booking.status === "expired") problems.push(`NeverWritten: ${id} stored as expired`);
  for (const [id, was] of before.read) {
    const now = after.read.get(id);
    if (!now) {
      // The retention sweep deletes a record 90 days after its last change.
      if (was.updated + RETAIN_MS >= at) problems.push(`ForwardOnly: ${id} vanished inside its retention`);
      continue;
    }
    if (now.status !== was.status && !EDGES[was.status].includes(now.status)) problems.push(`ForwardOnly: ${id} went ${was.status} -> ${now.status}`);
    const seqWas = was.sequence ?? 0;
    const seqNow = now.sequence ?? 0;
    if (seqNow < seqWas) problems.push(`SequenceGrows: ${id} fell from ${seqWas} to ${seqNow}`);
    if (now.status === "cancelled" && was.status === "confirmed" && seqNow <= seqWas) problems.push(`SequenceGrows: ${id} cancelled at SEQUENCE ${seqNow}`);
    if (now.created !== was.created || now.email !== was.email || now.expiresAt !== was.expiresAt)
      problems.push(`ForwardOnly: ${id} changed who, when, or its window`);
  }
  if (!answer.changed && JSON.stringify([...after.stored]) !== JSON.stringify([...before.stored]))
    problems.push(`NoSilentWrite: answered unchanged (${answer.why}) but storage moved`);
  if (answer.changed) {
    const stored = after.stored.get(answer.booking.id);
    if (JSON.stringify(stored) !== JSON.stringify(answer.booking)) problems.push(`AnswerIsStored: ${answer.booking.id} answered one record and stored another`);
  }
  return problems;
}

type Tally = Record<string, number>;
async function run(seedValue: number, limits: Limits, tally: Tally): Promise<{ trace: string[]; problems: string[] }> {
  const rng = generator(seedValue);
  const { api, map } = storage();
  let now = T0;
  await seed(api, [], now);
  const trace: string[] = [];
  for (let i = 0; i < STEPS; i++) {
    const tick = rng.pick(TICKS);
    // The clock moves between steps, so a lapse shows as its own edge.
    const lapsed = bookings(map, now);
    now += tick;
    if (tick) trace.push(`  +${tick / HOUR}h`);
    const ticked = bookings(map, now);
    const problems0 = stepProblems(lapsed, ticked, { changed: false, why: "missing", booking: null }, now);
    if (problems0.length) return { trace, problems: problems0 };
    const step = randomStep(rng, limits, map, now, i);
    const before = ticked;
    const answer = await step.run(api, now);
    const after = bookings(map, now);
    const outcome = answer.changed ? "changed" : answer.why;
    tally[outcome] = (tally[outcome] ?? 0) + 1;
    trace.push(`  ${step.op}: ${answer.changed ? "changed" : answer.why}`);
    const problems = [...stepProblems(before, after, answer, now), ...stateProblems(after.stored, limits, now)];
    if (problems.length) return { trace, problems };
  }
  return { trace, problems: [] };
}

describe("ledger.ts under random operation orders", () => {
  for (const limits of [
    { daily: 1, weekly: 2 },
    { daily: 2, weekly: 3 },
  ]) {
    it(`keeps every safety property at daily ${limits.daily}, weekly ${limits.weekly}, over ${SEEDS.length} seeds of ${STEPS} steps`, async () => {
      const tally: Tally = {};
      for (const s of SEEDS) {
        const result = await run(s, limits, tally);
        if (result.problems.length) throw new Error(`seed ${s}:\n${result.problems.join("\n")}\nsteps:\n${result.trace.join("\n")}`);
      }
      // The control on the generator: a run that never reaches a refusal would
      // pass CapHeld and OneHolderPerSlot without testing them. On 2026-12-01
      // the 400 seeds landed about 9,000 changes, 900 to 1,000 taken, and 927
      // cap refusals at a daily cap of 1 (67 at 2); the floors sit well below.
      if (SEEDS.length > 1) {
        expect(tally.changed).toBeGreaterThan(5_000);
        expect(tally.taken).toBeGreaterThan(500);
        expect(tally.cap).toBeGreaterThan(limits.daily === 1 ? 500 : 30);
      }
    });
  }
});
