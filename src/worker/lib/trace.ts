// trace.ts — one wrapper over Workers Traces so every span in this worker has a
// single import site and a single failure story. Bundled by wrangler at deploy;
// not served.
//
// WHY THE TRACER IS INJECTED RATHER THAN IMPORTED HERE. This module does NOT
// `import { tracing } from "cloudflare:workers"`, and that is load-bearing:
// the contract suite imports around.ts, webmention-send.ts, census.ts, and a
// dozen other worker modules directly, and `test:node` runs it under PLAIN NODE,
// whose ESM loader rejects the `cloudflare:` scheme at link time with
// ERR_UNSUPPORTED_ESM_URL_SCHEME. A static import here would take the whole
// suite down at import, before a single assertion ran — which is exactly why
// counter/src/counter.ts hand-rolls its Durable Object instead of importing the
// base class (gotcha 16). So the runtime's tracer is handed in by index.ts (the
// one module only workerd ever loads) at module-scope init, which happens
// before any handler can run. Under node it is never
// installed, `tracing` stays null, and every span degrades to a direct call.
//
// The wrapper also earns its keep on:
//   1. FAIL-SOFT, IN ONE PLACE. `wrangler dev` and the Vitest pool both expose
//      the API and report `span.isTraced === false` — verified 2026-07-29 at
//      compatibility_date 2026-06-01, where the calls succeed and record
//      nothing. Instrumentation must never be why dev diverges from prod.
//   2. ATTRIBUTES AT OPEN. Nearly every span wants an attribute or two set
//      before the body runs. `attrs` keeps that metadata next to the span name.
//   3. NAMING. Span names are a flat global namespace in the dashboard, so they
//      are worth holding to one convention: `<surface>.<phase>`, lowercase and
//      dot-separated (`home.grid.manifest`, `lens.discovery`, `cron.around`).
//      The dispatcher's own spans are the deliberate exception — they are named
//      `route <template>` so a trace tree reads as a route, not a slug.
//
// What this deliberately does NOT do: wrap the callback in try/catch. A span
// that fails to open must not swallow the error or re-run the work — several of
// these callbacks write KV, so a silent retry is strictly worse than an untraced
// request. Errors propagate; the span records them and ends.
//
// Attribute discipline matches the photo pipeline's: an attribute whose value is
// undefined is SKIPPED, never fabricated. A span that says nothing about a
// dimension is honest; one that says 0 or "unknown" is a lie you later read as
// data.

import { isCallable } from "./parse.ts";
import type { Span, SpanAttrs, SpanAttrValue, SpanName } from "./span-vocabulary.ts";

// The runtime's tracer, or null until index.ts installs it. ANNOTATED, because
// `let tracing = null` infers the type `null` and every read of `.enterSpan`
// below then fails on `never`. The shape is the sliver of `cloudflare:workers`
// this module uses; it is written out rather than imported for the reason the
// header gives at length.
type Tracing = {
  enterSpan<T>(name: string, fn: (span: Span) => T): T;
};

let tracing: Tracing | null = null;

// Called once from index.ts with the `tracing` export of
// cloudflare:workers. Anything without a usable enterSpan is rejected, so a
// runtime that drops or renames the export leaves spans inert rather than
// throwing on every request.
export function installTracing(candidate) {
  tracing = isCallable(candidate?.enterSpan) ? candidate : null;
}

// Stand-in span for the not-installed case, so callbacks can always assume the
// argument is there and call setAttribute on it unconditionally.
const INERT: Span = Object.freeze({
  setAttribute() {},
  end() {},
  isTraced: false,
});

function apply(span: Span, attrs: SpanAttrs<string> | undefined) {
  if (!attrs) return;
  for (const key in attrs) {
    const value = (attrs as Record<string, SpanAttrValue>)[key];
    // The one cast in this module, and it is at the only place a key stops
    // being statically known: `for...in` widens to string no matter what the
    // object's type is. Callers are checked at the call site, which is where
    // the name and the attribute literal are both in hand.
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the for...in key the comment above describes; callers are checked where the literal is in hand
    if (value !== undefined) span.setAttribute(key as never, value);
  }
}

// Set a batch of attributes on an open span under the same rule as `attrs` at
// open: undefined is skipped. For a span whose numbers are only known once the
// work is done, which is most cron spans.
export function setAttributes<N extends SpanName>(span: Span<N>, attrs: SpanAttrs<N>): void {
  apply(span, attrs);
}

// span(name, fn, attrs?) — run fn inside a span that ends when fn settles.
// Returns whatever fn returns (a promise stays a promise), so this can be
// dropped around an existing expression without changing its shape.
//
// GENERIC OVER THE NAME, which is what makes the attribute checking work: `N`
// is inferred as the literal string at the call site, so `SpanAttrs<N>` and the
// `Span<N>` handed to the callback both resolve to that span's own surface.
// Widen `name` to `string` anywhere on the way in and every attribute check
// silently becomes `${string}.${string}`, which accepts everything. That is the
// failure mode to watch for if this signature is ever edited: it does not
// error, it just stops checking.
export function span<N extends SpanName, T>(name: N, fn: (span: Span<N>) => T, attrs?: SpanAttrs<N>): T {
  const t = tracing;
  if (!t) return fn(INERT);
  return t.enterSpan(name, (s) => {
    apply(s, attrs);
    return fn(s);
  });
}
