// Slot computation, split out of index.ts so it can be imported without
// pulling in the Workflow class.
//
// index.ts re-exports BookingWorkflow (cal/src/workflow.ts), which imports
// `cloudflare:workers`. That's fine inside wrangler, which resolves the scheme
// at bundle time, but plain node can't load it: the default ESM loader only
// understands file:, data:, and node:, and the contract suite also runs under
// node (`bun run test:node`). So anything a contract test touches has to reach
// the slot logic WITHOUT going through index.ts. The site Worker's coffee.ts
// (/coffee/availability.json), terminal.ts and lib/tools.ts, and
// tools/tests/contract-shared.ts, all import from here for that reason.

import { generateSlots, fetchBusySWR, BOOK_MAX_STALE_MS } from "./availability.ts";
import { LedgerUnavailable, listHeld } from "./booking.ts";

// returns { slots, cal } where cal is the SWR calendar metadata (busy, ageMs,
// ok, source). Callers that only need the listing destructure { slots };
// route_book also reads { cal } to fail closed on an unvouchable calendar.
// timings (optional) collects per-step durations for a Server-Timing header.
export async function listOpenSlots(env, ctx, timings: Record<string, number> | null = null, options = {}) {
  const mark = (name, p) => {
    if (!timings) return p;
    const s = Date.now();
    return p.then(
      (v) => {
        timings[name] = Date.now() - s;
        return v;
      },
      (e) => {
        timings[name] = Date.now() - s;
        throw e;
      },
    );
  };
  // every held slot (pending request OR confirmed coffee) blocks its exact
  // slot AND counts toward the caps. listHeld asks the ledger once, which
  // derives the list from status (ledger.ts holds): a pending request stops
  // holding when its window lapses, a confirmed coffee a day after it ends.
  const [cal, held] = await Promise.all([mark("ics", fetchBusySWR(env, ctx, options)), mark("held", listHeld(env))]);
  // busy and held stay separate inputs: see generateSlots for why.
  const t = Date.now();
  const slots = generateSlots(env, cal.busy, held);
  if (timings) timings.slots = Date.now() - t;
  return { slots, cal };
}

// Public read-only availability. Unlike the human booking page's stale render,
// this contract is a scheduling signal: it returns no slots when the calendar
// cannot be vouched for within the same 15-minute bound used by /book, or when
// the ledger cannot say which slots are held.
export async function getPublicAvailability(env, ctx) {
  let listed: Awaited<ReturnType<typeof listOpenSlots>>;
  try {
    listed = await listOpenSlots(env, ctx);
  } catch (e) {
    if (!(e instanceof LedgerUnavailable)) throw e;
    listed = { slots: [], cal: { busy: [], ok: false, ageMs: Infinity, source: "none" } };
  }
  const { slots, cal } = listed;
  const ageMs = Number.isFinite(cal.ageMs) ? Math.max(0, cal.ageMs) : null;
  const available = !!cal.ok && ageMs != null && ageMs <= BOOK_MAX_STALE_MS;
  return {
    available,
    stale: !available || cal.source === "stale",
    source: cal.source,
    checkedAt: new Date().toISOString(),
    ageSeconds: ageMs == null ? null : Math.floor(ageMs / 1000),
    timezone: env.HOST_TIMEZONE || "UTC",
    bookingUrl: "https://aadhar.sh/coffee",
    slots: available
      ? slots.map(({ start, end }) => ({
          start: new Date(start).toISOString(),
          end: new Date(end).toISOString(),
          startMs: start,
          endMs: end,
          durationMinutes: Math.round((end - start) / 60000),
        }))
      : [],
  };
}
