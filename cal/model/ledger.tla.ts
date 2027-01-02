// TLA-ts model of cal/src/ledger.ts that runs the real code (README.md,
// "Model of the code"). check-code.ts copies it once per config, swapping the
// import, LIMITS and SLOTS lines below, so keep each on one line.
// Each exported action is one Durable Object request. A request is atomic
// because the Counter handler awaits only storage between its first read and
// its last write (counter/src/counter.ts), so each op runs to completion here.
import { book, holds, current, reschedule, transition, HOLD_TAIL_MS } from "../src/ledger.ts";

const DAY = 86_400_000;
const HOUR = 3_600_000;
const TTL = 7 * DAY; // PENDING_TTL_DAYS = 7 (booking.ts default, wrangler.test.toml)
const LOOKAHEAD = 14 * DAY; // MAX_LOOKAHEAD_DAYS = 14
const LIMITS = { daily: 2, weekly: 2 };

type Id = "a" | "b";
type SlotName = "x" | "y";

// Day 1 starts at DAY; week buckets are 7-day blocks from 0.
const SLOTS = { x: { start: 1 * DAY + 10 * HOUR, end: 1 * DAY + 10.5 * HOUR }, y: { start: 2 * DAY + 10 * HOUR, end: 2 * DAY + 10.5 * HOUR } };
const slotOf = (name: SlotName) => {
  const s = SLOTS[name];
  return { start: s.start, end: s.end, day: "d" + Math.floor(s.start / DAY), week: "w" + Math.floor(s.start / (7 * DAY)) };
};

let now = 0;
let store: Record<string, any> = {};
// Ghost state: what the outside world was told.
let confirmed: Record<string, boolean> = {}; // invite sent and not withdrawn
let retired: Record<string, boolean> = {}; // seen declined, expired or cancelled

const storage = {
  get: async (k: string) => store[k],
  // SEQUENCE (the RFC 5545 counter) climbs by 1 on every reschedule or cancel
  // of a confirmed booking, so moving x to y and back never repeats a state.
  // No invariant reads it, so the model stores it as 0.
  put: async (k: string, v: Record<string, unknown>) => {
    store = { ...store, [k]: { ...v, sequence: 0 } };
  },
  delete: async (k: string) => {
    const had = k in store;
    const next: Record<string, any> = {};
    for (const key of Object.keys(store)) if (key !== k) next[key] = store[key];
    store = next;
    return had;
  },
  list: async (o: { prefix: string }) => {
    const m = new Map<string, unknown>();
    for (const key of Object.keys(store)) if (key.startsWith(o.prefix)) m.set(key, store[key]);
    return m;
  },
};

const bookings = () => Object.keys(store).map((k) => store[k]);

const observe = () => {
  for (const b of bookings()) {
    const s = current(b, now).status;
    if (!retired[b.id] && (s === "declined" || s === "expired" || s === "cancelled")) retired = { ...retired, [b.id]: true };
  }
};

// route_book: generateSlots offers only future slots inside the lookahead.
export const bookSlot = (id: Id, slot: SlotName) => {
  const s = slotOf(slot);
  if (s.start <= now || s.start > now + LOOKAHEAD) return;
  const booking = { id, name: "", email: "", topic: "", created: now, status: "pending" as const, expiresAt: now + TTL, updated: now, ...s };
  void book(storage, booking, LIMITS, now).then(() => observe());
};

export const approve = (id: Id) => {
  void transition(storage, { id, from: "pending", to: "confirmed" }, now).then((a) => {
    if (a.changed) confirmed = { ...confirmed, [id]: true };
    observe();
  });
};

export const decline = (id: Id) => {
  void transition(storage, { id, from: "pending", to: "declined" }, now).then(() => observe());
};

export const cancel = (id: Id) => {
  void transition(storage, { id, from: "confirmed", to: "cancelled" }, now).then((a) => {
    if (a.changed) confirmed = { ...confirmed, [id]: false };
    observe();
  });
};

// route_reschedule_save: the picker offers future slots only.
export const move = (id: Id, slot: SlotName) => {
  const s = slotOf(slot);
  if (s.start <= now || s.start > now + LOOKAHEAD) return;
  void reschedule(storage, { id, ...s }, LIMITS, now).then(() => observe());
};

// Time jumps to the moments where something changes: the slots end, their
// hold tail runs out, a pending window lapses, retention runs out.
export const tick = (to: 0 | 1 | 2 | 3) => {
  const at = [DAY + 11 * HOUR, 3 * DAY + 12 * HOUR, 8 * DAY, 100 * DAY][to];
  if (at <= now) return;
  now = at;
  observe();
};

// 1. No two bookings that hold at `now` overlap.
export const oneHolderPerSlot = () => {
  const live = bookings().filter((b) => holds(b, now));
  for (const x of live) for (const y of live) if (x.id !== y.id && x.start < y.end && x.end > y.start) return false;
  return true;
};

// 2. The bookings that hold stay within the daily and weekly caps.
export const capsHeld = () => {
  const live = bookings().filter((b) => holds(b, now));
  for (const x of live) {
    if (live.filter((y) => y.day === x.day).length > LIMITS.daily) return false;
    if (live.filter((y) => y.week === x.week).length > LIMITS.weekly) return false;
  }
  return true;
};

// 3. A booking the guest was told is confirmed stays confirmed in the ledger
//    until its slot has passed by the hold tail, unless cancelled.
export const confirmedKept = () => {
  for (const id of Object.keys(confirmed)) {
    if (!confirmed[id]) continue;
    const b = store["b:" + id];
    if (b === undefined) return false;
    if (b.end + HOLD_TAIL_MS > now && current(b, now).status !== "confirmed") return false;
  }
  return true;
};

// 4. Status only moves forward: a booking seen retired never reads as live again.
export const forwardOnly = () => {
  for (const id of Object.keys(retired)) {
    const b = store["b:" + id];
    if (b === undefined) continue;
    const s = current(b, now).status;
    if (s === "pending" || s === "confirmed") return false;
  }
  return true;
};
