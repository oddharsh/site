// cal/test/preload.ts — what the Worker source needs before it can load on bun.
//
// The suite runs on the HOST: the route handlers, the booking store and the
// email builders execute in bun's process, and only the bindings (KV, the
// ledger's Durable Object) live in a workerd that cal/test/harness.ts boots.
// That is what lets a test stub `globalThis.fetch` and watch the
// worker's own outbound calls, the same shape the old in-isolate Vitest suite
// had, without a Vite chain to get there. One Worker global is missing on a
// host, and it is supplied here rather than in the source, because the source
// is correct for the runtime it ships to.
//
// `caches`. cal/src/index.ts edge-caches the slot list (/slots.html) for
//    30s through `caches.default` and deletes the entry on every booking
//    action. Bun has no CacheStorage global at all (`typeof caches` is
//    "undefined", measured 2026-09-02 on 1.4.0), so a stand-in that always
//    misses is installed. What that costs is stated rather than hidden: the
//    cache HIT path on GET /slots.html is not exercised by this suite. It was
//    never asserted under the Vitest pool either, where miniflare's cache was
//    real but no test read the same page twice, so the loss is potential
//    coverage and nothing checked before is checked less now. The DELETE calls
//    sit inside ctx.waitUntil and resolve false.
const alwaysMiss = {
  match: async () => undefined,
  put: async () => undefined,
  delete: async () => false,
};
(globalThis as { caches?: unknown }).caches = {
  default: alwaysMiss,
  open: async () => alwaysMiss,
};

// Bun's own fetch, kept for cal/test/harness.ts before tools/lib/no-network.ts
// (the next preload in bunfig.toml) replaces the global with its tripwire. The
// harness reaches its workerd on 127.0.0.1 with it, the only thing it is for.
// `??=` so a second evaluation of this file can't capture the tripwire instead.
export const DOOR_FETCH = Symbol.for("aadhar.sh/cal-harness-door-fetch");
(globalThis as Record<symbol, unknown>)[DOOR_FETCH] ??= globalThis.fetch;
