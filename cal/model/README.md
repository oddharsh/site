# Booking models

Two TLA+ models of the /coffee booking flow, checked with
[everystate](https://github.com/mattzcarey/everystate) 0.4.1, a TLC-compatible
model checker written in Rust.

- `CoffeeLedger.tla` is the design `cal/src/ledger.ts` implements: one Durable
  Object instance owns every booking, and a slot is held because a live booking
  sits on it.
- `Coffee.tla` is the design before it, as `cal/src` ran at `19665e4c`
  (2026-11-28). It is kept as the record of the findings below.

```bash
npm install -g everystate@0.4.1
bun cal/model/check.ts
```

`check.ts` takes `EVERYSTATE=<path>` when the binary isn't on `PATH`. It runs in
about 6 s; `--full` adds all 9 actors with crashes and retries (11.7M states),
about 45 s. Nothing runs it in CI yet.

## What each action stands for

| Model action | Code |
|---|---|
| `Transition(a, "pending", "confirmed")` | `route_approve` → `decide` → `ledger.ts transition` |
| `Transition(a, "pending", "declined")` | `route_decline` |
| `Transition("expire", ...)` | `workflow.ts expireIfStillPending`, retried by `step.do` |
| `Transition("cancel", ...)` | `route_cancel_apply` |
| `Move` | `route_reschedule_save` → `ledger.ts reschedule` |
| `BookStart`, `BookCommit` | `route_book`: the `/slots` read, then `ledger.ts book` |
| `Mail` | the route's `ctx.waitUntil(mail...)` after the ledger answers |
| `Crash` | a client disconnect cancelling the handler, or a step retry |
| `Holds` | `ledger.ts holds` |

Each DO operation is one step because the Counter handler awaits only storage
between its first read and its last write (`counter/src/counter.ts`). A change
that awaits anything else inside a ledger operation breaks that, and the
`split` mutant shows what follows.

## Bounds and what is left out

- 3 bookings, 2 slots on one day, the daily cap at 1 or 2.
- Time is one flag: b1's pending window has lapsed or not.
- Left out: KV's cross-region lag (it only widened the old windows), the
  calendar feed, the weekly cap (the same code path as the daily one), and the
  90-day sweep.
- The known gap: mail is sent at most once. A request cut after its ledger call
  keeps the change and drops the mail (`InviteDelivered` and `TellsTheTruth`
  under crashes).

## Findings against the design before the ledger

Each is a run in `check.ts` that must still fail on `Coffee.tla`. Findings 1
and 2 were also replayed against the real code with a KV proxy that forced the
interleaving, 10 runs out of 10; without the forced interleaving, neither
outcome happened.

1. An approve and a decline both inside `setStatus`'s get-put gap: the guest
   got an invite and a decline, the decline freed the slot, and a second guest
   could book the confirmed half hour.
2. An expiry step retried after `releaseSlot` threw found the booking already
   expired and released nothing; the slot stayed claimed and hidden until it
   passed.
3. A reschedule writing back a whole record a decline had already retired
   brought the booking back as pending on the new slot.
4. A double-submitted reschedule took the slot it had just moved into for its
   old one and released it.
5. A request cut between its steps left a Durable Object claim with no hold:
   the slot looked free and refused every booking.
6. An approve and the expiry timer racing: an invite went out and the slot was
   freed.

A seventh came from reading the design rather than the model: the daily cap
was counted from a KV list, so two guests on different slots each passed a
cap of one. `CapHeld` and the `capsOutside` mutant cover it.

Last confirmed against the code on 2026-11-29, in the change that added
`cal/src/ledger.ts`.
