// cal/test/harness-entry.ts: what cal/wrangler.test.toml boots in the harness's workerd.
//
// cal's routes, the BookingWorkflow class, and the Counter Durable Object that
// holds the booking ledger, so the suite runs the ledger the way production
// does: one instance, with workerd admitting one request at a time. Production
// never loads this file. The site Worker routes to cal/src/index.ts, and
// aadhar-counter exports Counter itself (counter/src/index.ts).
import { Counter as ProductionCounter } from "../../counter/src/counter.ts";

export { default, BookingWorkflow } from "../src/index.ts";

/** Counter plus one route the suite needs and production must never have: wipe
 *  the instance, so each test starts from an empty, unseeded ledger. */
export class Counter extends ProductionCounter {
  async fetch(request) {
    if (new URL(request.url).pathname === "/__test/clear") {
      await this.state.storage.deleteAll();
      return new Response(null, { status: 204 });
    }
    return super.fetch(request);
  }
}
