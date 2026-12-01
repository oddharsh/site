# cal — coffee booking module

The root site Worker serves this module at `/coffee`. Production bindings and
booking policy live in [cloudflare.config.ts](../cloudflare.config.ts).

## Booking flow

- `GET /coffee` is a built page: `tools/build.ts` bakes `bookingPage(env)` from
  `src/templates.ts` with the Worker's vars. Its open slots arrive from
  `/coffee/slots.html`, a fragment of radio inputs rendered from the host's iCal
  feed and the held slots, and edge-cached for 30 seconds. Every booking action
  deletes that cache entry. `/coffee/pick` renders the same list inline for
  readers without scripts, and `/coffee/slots` returns it as JSON on each request.
- `POST /coffee/book` requires a calendar snapshot no older than 15 minutes.
  The booking ledger, one Durable Object instance, takes the slot only if no
  other booking holds it and the day and week are under their caps, then the
  approval email goes out. Booking IDs remain 32 hexadecimal characters.
- Signed approve/decline links let the host decide. Approval sends an ICS invite;
  decline frees the slot in the same ledger call that records it.
- Signed `/coffee/location` links let the host choose or update the venue.
  Confirmed bookings send an updated invite with an incremented sequence number.
- A pending request stops holding its slot after `PENDING_TTL_DAYS` and reads
  as expired from then on. The ledger derives that on every read, so no timer
  has to wake up to write it.

`src/slots.ts` owns the slot calculation and public availability payload shared
by the JSON endpoint, terminal, and MCP tool. [src/ledger.ts](src/ledger.ts)
owns every booking and says why one owner; [model/](model/README.md) holds the
TLA+ models that checked the design and the races the design before it had.

## Development

Run from the repository root:

```sh
bun install --frozen-lockfile
bun run --filter cal-aadhar-sh test
```

The suite runs route code in Bun and uses `wrangler.test.toml` for real local
KV and Durable Object bindings, the last running the real Counter
class and so the real ledger. [test/harness.ts](test/harness.ts) explains that split;
[test/preload.ts](test/preload.ts) supplies the host shims. The cache shim always
misses, so these tests do not exercise the slot list's edge-cache hit path.

## Operations

`ICAL_URL`, `RESEND_API_KEY`, and `SIGNING_SECRET` belong to the root Worker.
Resend must verify the sending domain and allow the configured `HOST_EMAIL`.
Use the [secret rotation runbook](../docs/MAINTENANCE.md#rotate-cals-calendar-or-approval-secret)
for calendar changes, signing-key rotation, and the optional work-calendar redirect.
Use the [site release path](../docs/MAINTENANCE.md#cicd-release-path) to deploy.

After a deliberate booking smoke test, verify the host approval email, requester
invite, and calendar entry. The local suite intercepts email; it cannot establish
that Resend delivered a message or a calendar client accepted it.

## Limits

The ICS parser expands supported recurrence rules up to 120 days. Recurrences
step in UTC, so occurrences across a daylight-saving transition can be an hour
off. Unsupported recurrence shapes keep only their base occurrence; `VTIMEZONE`
blocks are not expanded. See [src/availability.ts](src/availability.ts).

Rescheduling requires contacting the host. Requester email addresses are checked
for syntax, but ownership is not verified. Slots display in the host timezone.
