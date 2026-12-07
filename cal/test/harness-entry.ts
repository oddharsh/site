// cal/test/harness-entry.ts: what cal/wrangler.test.toml boots in bare workerd.
//
// Two things. The Counter Durable Object that holds the booking ledger, so the
// suite runs the ledger the way production does: one instance, with workerd
// admitting one request at a time. And a door: the default export answers the
// bun process that runs cal's route code (cal/test/harness.ts), handing it this
// Worker's real KV and Counter over HTTP on 127.0.0.1. Production never loads
// this file. The site Worker routes to cal/src/index.ts, and aadhar-counter
// exports Counter itself (counter/src/index.ts).
import { Counter as ProductionCounter } from "../../counter/src/counter.ts";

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

// The KV methods cal/src and the suite call, and no others.
const KV_METHODS = new Set(["get", "put", "list", "delete"]);

export default {
  // POST /kv/<method> with the call's arguments as a JSON array answers
  // {"value": <what the binding returned>}. Anything sent to /do goes to the
  // Counter named by x-door-object, at the URL in x-door-url, as it came in.
  async fetch(request: Request, env: { BOOKINGS: KVNamespace; COUNTER: DurableObjectNamespace }): Promise<Response> {
    const { pathname } = new URL(request.url);
    if (pathname === "/do") {
      const name = request.headers.get("x-door-object");
      const url = request.headers.get("x-door-url");
      if (name === null || url === null) return new Response("x-door-object and x-door-url are required", { status: 400 });
      const stub = env.COUNTER.get(env.COUNTER.idFromName(name));
      return stub.fetch(url, { method: request.method, headers: request.headers, body: request.body });
    }
    const method = pathname.startsWith("/kv/") ? pathname.slice("/kv/".length) : null;
    if (method === null || !KV_METHODS.has(method)) return new Response(`no door at ${pathname}`, { status: 404 });
    const args: unknown = await request.json();
    if (!Array.isArray(args)) return new Response("the body is the call's arguments, as a JSON array", { status: 400 });
    const value = await env.BOOKINGS[method](...args);
    return Response.json({ value: value ?? null });
  },
};
