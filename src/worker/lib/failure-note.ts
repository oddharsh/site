// Which route answered a request, and why a handler chose a 5xx, carried to the
// one log line dispatch.ts writes per request.
//
// Workers Issues alerts carry a status and nothing else: no route, ray, stack
// or version. Three workers-issue reports (oddharsh/site 1947, 2092, 2177)
// waited weeks on that, although the answer sat in logs.issues and logs.traces
// for 7 days each time. dispatch.ts now console.errors every 5xx with the route
// template and the reason noted here, and Issues titles an error-log issue with
// that text, so the alert itself names the handler.
//
// Keyed on the Request OBJECT, like mcp-protocol.ts's MCP era: route() hands the
// same object down to every handler, while a handler's Response is often rebuilt
// on the way out (withSerendipitySecurityHeaders, forMethod). A self-dispatch
// builds a new Request, so a failure inside this site's own /lens probe never
// lands on the outer request.
//
// Node-safe (gotcha 16): the contract suite imports it outside workerd.

type Answer = { route?: string; reason?: string; cause?: unknown };
const ANSWERS = new WeakMap<Request, Answer>();

function answerOf(request: Request): Answer {
  const seen = ANSWERS.get(request);
  if (seen) return seen;
  const fresh: Answer = {};
  ANSWERS.set(request, fresh);
  return fresh;
}

// Set by dispatchTraced before the handler runs, so a handler that throws still
// has its route on record.
export function noteRoute(request: Request, template: string): void {
  answerOf(request).route = template;
}

// `reason` is a short snake_case code the handler owns (lens outcomes like
// `not_an_image`, `pool_read_threw`); `cause` is the caught error, when there
// is one, so its message reaches the log instead of dying in a catch.
export function noteFailure(request: Request, reason: string, cause?: unknown): void {
  const answer = answerOf(request);
  answer.reason = reason;
  answer.cause = cause;
}

export function answerNoted(request: Request): Answer | undefined {
  return ANSWERS.get(request);
}
