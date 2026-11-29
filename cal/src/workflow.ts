// workflow.ts: the durable per-booking expiry timer.
//
// Every booking gets its own Workflow instance whose whole job is: wait up to
// PENDING_TTL_DAYS for the host to decide, and if they never do, mark the
// booking expired. The slot itself is already free by then: the ledger stops
// counting a pending booking as held at its expiresAt (ledger.ts holds), so
// this step only records what happened, for the approve and decline pages.
// One instance per booking needs no shared index to scan, which a batch cron
// sweep would.
//
// The confirm/decline transitions themselves stay in the request routes
// (index.ts): they're synchronous, instantly reflected in /slots, and their
// emails are covered by the integration tests' fetch stub, which can't reach a
// Workflow's outbound calls. So the workflow deliberately does NOT send mail;
// its only side effect is one ledger transition. When the host DOES act, the
// route fires a "host-decision" event that resolves the wait early, so the
// instance completes in milliseconds instead of sitting in `waiting` for a week.
//
// The instance id IS the booking id (see route_book), so the routes can address
// the exact instance with env.BOOKING_WORKFLOW.get(bookingId).sendEvent(...).
//
// This class is exported from the ROOT worker entry (src/worker/index.ts
// re-exports it) because the `workflows` binding's class_name must resolve on
// the deployed Worker.

import { WorkflowEntrypoint } from "cloudflare:workers";
import { decide } from "./booking.ts";

// WorkflowEntrypoint is GENERIC over its Env, and without the parameter
// `this.env` is unknown. The bindings this class reads are the site Worker's,
// which no type declares in one place, so the record is the honest shape.
export class BookingWorkflow extends WorkflowEntrypoint<Record<string, any>> {
  async run(event, step) {
    const { id } = event.payload;
    const ttlDays = +this.env.PENDING_TTL_DAYS || 7;

    // Block until the host approves/declines (the route sends this event) OR the
    // pending window elapses. waitForEvent throws on timeout; a clean return
    // means the host acted and the route already moved the booking + slot.
    let acted = false;
    try {
      await step.waitForEvent("wait for host decision", {
        type: "host-decision",
        timeout: `${ttlDays} days`,
      });
      acted = true;
    } catch {
      acted = false; // timed out — the host never clicked
    }
    if (acted) return;

    // Timed out. Expire it, but only if it's still pending: a host-decision
    // event we failed to receive (redeploy, missed sendEvent) must never
    // clobber a booking the route already confirmed.
    await step.do("expire-if-still-pending", () => expireIfStillPending(this.env, id));
  }
}

// The timeout step's body, outside the class so cal/test can run it on the host
// (the class itself only runs in workerd). One ledger call, so a step.do retry
// after a failure anywhere in it is safe: the rerun finds the booking expired
// and changes nothing, and there is no slot to release on either run.
export async function expireIfStillPending(env, id: string) {
  await decide(env, id, { from: "pending", to: "expired" });
}
