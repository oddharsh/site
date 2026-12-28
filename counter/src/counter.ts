// counter.ts — the Counter Durable Object, which aadhar-counter implements and
// aadhar-sh binds as COUNTER.
//
// It lived in the site Worker (src/worker/counter.ts) from 2026-07-01 until it
// moved here by transfer on 2026-09-29, because a Worker that implements a
// Durable Object gets no preview URLs (docs/MAINTENANCE.md, "Preview URLs").
// The transfer kept the namespace, so "homepage-visits" is the same object it
// was.
//
// Same wire protocol the site's /hit handler speaks: GET https://do/ increments
// and returns {n}; ?peek=1 reads without bumping (bots, prerender). Storage is
// the per-object SQLite-backed KV (state.storage).
//
// This class also backs the coffee booking ledger, under the instance name
// "coffee-ledger" (cal/src/ledger.ts, which says why one instance owns every
// booking). Two jobs in one class is deliberate: instances are isolated by
// name, so the ledger shares nothing with "homepage-visits", and a second class
// would be a Durable Object lifecycle change for no gain. From 2026-08 to
// 2026-11 the same class held one claim per coffee slot, under instances named
// `coffee-slot:<start>:<end>`; those hold one stale key each and nothing reads
// them.
//
// It is hand-rolled rather than extending DurableObject from
// "cloudflare:workers", for the reason gotcha 16 gives: the contract suite
// imports these modules outside workerd, where that scheme does not resolve.

import { serve } from "../../cal/src/ledger.ts";
import { jsonResponse, PLAIN_JSON } from "../../src/worker/lib/http.ts";

// Same bytes and headers as Response.json(): this only ever answers aadhar-sh.
const json = (body, status = 200) => jsonResponse(body, status, PLAIN_JSON, { pretty: false });

const LEDGER_PATH = "/ledger/";

export class Counter {
  state: DurableObjectState;

  constructor(state: DurableObjectState) {
    this.state = state;
  }

  async fetch(request) {
    const url = new URL(request.url);

    // The ledger reads its body BEFORE serve() touches storage, so the handler
    // awaits only storage from its first read to its last write, and the
    // instance runs it to completion before admitting the next request.
    if (url.pathname.startsWith(LEDGER_PATH)) {
      let body;
      try {
        body = await request.json();
      } catch {
        return json({ ledger: 1, ok: false, error: "bad-request" }, 400);
      }
      return json(await serve(this.state.storage, url.pathname.slice(LEDGER_PATH.length), body, Date.now()));
    }

    // Anything else but the odometer is refused, so a path this code does not
    // know can never bump a count. That includes /reserve and /release, which
    // cal called per slot before the ledger: during a deploy, aadhar-sh's
    // previous code may still call them, and a 404 makes it refuse the booking.
    if (url.pathname !== "/") return json({ error: "not found" }, 404);

    let n = (await this.state.storage.get<number>("n")) || 0;

    if (url.searchParams.has("peek")) return json({ n });

    // default: atomic increment (classic-90s-counter behavior, no session dedup)
    n += 1;
    await this.state.storage.put("n", n);
    return json({ n });
  }
}
