// webmcp.js — first-party WebMCP registration for this origin.
//
// Until now the site's browser-local tool catalog came entirely from the edge:
// Cloudflare injects `/.webmcp/bridge.js`, which reads `/mcp` and registers what
// it finds into `document.modelContext`. That was free and it is no longer
// enough, for three measured reasons (Chrome 152, 2026-08-25):
//
// 1. IT IS OFF ON THE HOMEPAGE. `/` registers 0 tools while `/whoareyou`
//    registers 25, on the same injected tag. The homepage navigation reconstructs
//    from a dcz delta (transferSize 300, decodedBodySize 37769 against an origin
//    body of 37831) and the injected script is in the 62 bytes that go missing,
//    because HTMLRewriter at the edge cannot rewrite a zstd delta. Gotcha 20
//    inverted: there, an edge rewrite invalidated something derived from the
//    Worker; here a Worker feature silently deletes the edge rewrite. It fails
//    on returning visitors, on the busiest page, with nothing logged.
//
// 2. THE BROWSER DROPS MOST ANNOTATIONS, which the earlier note in this repo
//    blamed on the bridge. Measured by passing all five and reading them back:
//    `readOnlyHint` survives, `destructiveHint`, `idempotentHint`,
//    `openWorldHint` and `title` are discarded, and Chrome adds
//    `untrustedContentHint`, which is not an MCP annotation at all. So the
//    decoration in lib/mcp-tools.ts cannot reach a page-driven agent, and
//    `representation_capture` (which INSERTs a D1 row) is indistinguishable from
//    `now_playing`. There is no standard channel that says "this one writes".
//
//    Re-measured 2026-11-03 in Chrome 156 and Canary 159: the spec's own
//    `consequentialHint`, `untrustedContentHint` and `debugging` now survive
//    beside `readOnlyHint`, and MCP's three are still dropped. So a write now
//    has a channel (`consequentialHint`), and registerTool() below fills all
//    three it can.
//
// 3. A SERVER REGISTRY CANNOT HOLD A PAGE TOOL. Everything the bridge registers
//    would work identically as a plain HTTP endpoint with no browser involved.
//    The tools worth having here read what is on the screen.
//
// So this module owns registration instead, and carries the safety information
// through the one channel the browser leaves intact: the description text an
// agent actually reads. Where the standard cannot express consent, this asks the
// human directly (see gate() below).
//
// Loaded on idle from nav.js, so it costs nothing on the critical path. It is
// content-hashed into /a/ at build (build.ts STRING_ASSETS rewrites the
// `import()` specifiers that reach it), so it ships with a q11 twin.

// The spec hangs the object on `document` (partial interface Document, read
// 2026-09-11) and that is where Chrome 152+ puts it. `navigator.modelContext`
// was the earlier shape, and it is still what a polyfill or a readiness scanner
// shims in a browser that has no native API at all: isitagentready.com loads
// this page, records calls to navigator.modelContext, and reported "No tools
// registered via navigator.modelContext" for as long as this line read only
// `document`. Measured 2026-09-11 with a shim in Chrome 153: 0 registrations
// before, the whole /mcp catalog after. Native first, since a page holding both
// should register where the browser will actually route an agent's call.

const MC: ModelContext | null =
  (globalThis.document && globalThis.document.modelContext) || (globalThis.navigator && globalThis.navigator.modelContext) || null;

/**
 * A native ModelContext has getTools(); a shim may not. Read the catalog where
 * it can be read and treat everything else as empty, because "cannot list" is
 * not "nothing is registered" and must not block a registration.
 * */
async function listTools(): Promise<Array<{ name: string }>> {
  if (!MC || !MC.getTools) return [];
  try {
    return await MC.getTools();
  } catch (error) {
    return [];
  }
}

const META = {
  "io.modelcontextprotocol/protocolVersion": "2026-07-28",
  "io.modelcontextprotocol/clientCapabilities": {},
};

// ---- the audit log --------------------------------------------------------
//
// A consent dialog somebody answers once and never sees again is a dialog they
// will click through. The log is the other half: what was asked for, what ran,
// and what they refused. It is per-document and in memory on purpose. Nothing
// here is reported anywhere and a reload clears it, because this records what
// an agent did to THIS page in front of THIS person rather than building a
// profile of either.

const audit: Array<{ name: string; at: number; ms: number; outcome: "ok" | "refused" | "failed" | "cancelled"; gated: boolean }> = [];

const listeners: Set<() => void> = new Set();
let registered = 0;
let seq = 0;

function notify() {
  for (const fn of listeners) {
    // A broken listener must never break registration or a tool call. The tray
    // is an observer of both, never part of either operation.
    try {
      fn();
    } catch (error) {
      /* ignored on purpose */
    }
  }
}

// `started` is performance.now(), which no clock change can move: Date.now() is
// the wall clock, so an NTP correction while the consent gate waited could
// read a call as negative or hours long. `at` stays a wall time for display.
function record(name, started, outcome, gated) {
  audit.push({ name, at: performance.timeOrigin + started, ms: performance.now() - started, outcome, gated });
  notify();
}

/** Is there a WebMCP implementation on this page at all? */
export function available() {
  return MC !== null;
}

/** Every tool call this page has served this session, newest last. */
export function callLog() {
  return audit.slice();
}

/**
 * Subscribe to registration and to every tool call. Returns an unsubscribe.
 * */
export function onActivity(fn: () => void) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

/** What the tray reads: the tally, plus the last few calls. */
export function summary() {
  const counted = (outcome) => audit.filter((c) => c.outcome === outcome).length;
  return {
    registered,
    calls: audit.length,
    ok: counted("ok"),
    refused: counted("refused"),
    failed: counted("failed"),
    gated: audit.filter((c) => c.gated).length,
    recent: audit.slice(-6).reverse(),
  };
}

/** The names currently in the browser-local catalog, whoever registered them. */
export async function catalog() {
  return (await listTools()).map((t) => t.name);
}

// ---- the annotation channel -------------------------------------------------
//
// Chrome keeps the WebMCP hints and throws MCP's away, so `destructiveHint`,
// `idempotentHint` and `openWorldHint` are restated as prose on the end of the
// description. It reads as a sentence to a model and
// it is the only place the information survives. Kept short on purpose: this is
// appended to 25 descriptions and a paragraph each would crowd out the tool.

/**
 * Two different things get called "not read-only" and collapsing them is what
 * would make the gate useless. A page tool that repaints the Lens window really
 * does modify its environment, so `readOnlyHint: false` is the honest annotation
 * for it, and stopping to ask permission for a repaint would train the person to
 * click through the dialog that matters. The line the gate draws is narrower:
 * does the effect OUTLIVE the session and can the person see it happen. A
 * repaint is visible and reversible. A D1 row is neither.
 *
 *
 *
 * */
function safetyNote(a: Record<string, unknown>, writes: boolean): string {
  const parts: any[] = [];
  if (writes) parts.push("WRITES DATA on this origin");
  else if (a.readOnlyHint === false) parts.push("changes what is on the person's screen, and nothing else");
  else parts.push("read-only");
  if (a.destructiveHint === true) parts.push("destructive");
  if (a.idempotentHint === false) parts.push("repeat calls repeat the effect");
  if (a.openWorldHint === true) parts.push("fetches from the public internet");
  const tail = writes ? " This page asks the person to confirm before it runs." : "";
  return " [safety: " + parts.join("; ") + "." + tail + "]";
}

// ---- the consent gate -------------------------------------------------------
//
// `consequentialHint` lets an agent or browser ask first, but it is a hint:
// nothing makes an agent honor it, and Chrome 152 and 153 drop it on
// registration. So the page stays the party that checks, and the person the
// one who says yes. A tool whose annotations say it writes gets a real dialog
// before it runs.
//
// This is deliberately NOT a `confirm()`. A native confirm is modal to the whole
// tab and gives no room to show what the agent actually asked for, and the
// arguments are the entire question: "capture a representation" is fine and
// "capture a representation of <someone else's URL>" may not be.

let dialog: HTMLDialogElement | null = null;
let lastAnswer: Promise<unknown> = Promise.resolve();

// One dialog element holds one question, so calls wait their turn for it. A
// second call used to overwrite the first one's question and share its answer.
function gate(name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<boolean> {
  const answer = lastAnswer.then(() => ask(name, args, signal));
  lastAnswer = answer.catch(() => {});
  return answer;
}

function ask(name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<boolean> {
  if (!globalThis.document || !document.body || signal?.aborted) return Promise.resolve(false);
  if (!dialog) {
    dialog = document.createElement("dialog");
    dialog.id = "webmcp-consent";
    dialog.setAttribute("aria-labelledby", "webmcp-consent-h");
    dialog.style.cssText =
      "padding:0;border:2px outset #d4d0c8;background:#ece9d8;color:#000;font:11px var(--font-ui,Tahoma,Verdana,sans-serif);max-width:30rem;box-shadow:2px 2px 8px rgba(0,0,0,.4)";
    document.body.appendChild(dialog);
  }
  const d = dialog;
  let body = "";
  try {
    body = JSON.stringify(args, null, 1);
  } catch (e) {
    // oxlint-disable-next-line typescript/no-base-to-string -- display fallback for an argument that JSON could not serialize
    body = String(args);
  }
  d.innerHTML = "";
  const wrap = document.createElement("div");
  const bar = document.createElement("div");
  bar.id = "webmcp-consent-h";
  bar.textContent = "An agent wants to change something";
  bar.style.cssText = "background:linear-gradient(#3f8bdc,#2d78bd);color:#fff;font-weight:700;padding:4px 8px";
  const inner = document.createElement("div");
  inner.style.cssText = "padding:10px 12px";
  const p = document.createElement("p");
  p.style.cssText = "margin:0 0 8px";
  p.textContent = "The tool " + name + " writes data on aadhar.sh. Your agent may not stop to ask, so this page is asking you instead.";
  const pre = document.createElement("pre");
  pre.textContent = body;
  pre.style.cssText =
    'margin:0 0 10px;padding:6px;background:#fff;border:1px solid #7f9db9;max-height:9rem;overflow:auto;font:11px var(--font-mono,"Courier New",monospace);white-space:pre-wrap;overflow-wrap:anywhere';
  const row = document.createElement("form");
  row.method = "dialog";
  row.style.cssText = "display:flex;gap:6px;justify-content:flex-end";
  const no = document.createElement("button");
  no.type = "submit";
  no.value = "no";
  no.autofocus = true;
  no.textContent = "Refuse";
  const yes = document.createElement("button");
  yes.type = "submit";
  yes.value = "yes";
  yes.textContent = "Allow once";
  for (const b of [no, yes])
    b.style.cssText =
      "min-width:5.5rem;padding:3px 10px;font:11px var(--font-ui,Tahoma,Verdana,sans-serif);border:2px outset #d4d0c8;background:#ece9d8;cursor:pointer";
  row.append(no, yes);
  inner.append(p, pre, row);
  wrap.append(bar, inner);
  d.setAttribute("closedby", "any");
  d.appendChild(wrap);

  return new Promise((resolve) => {
    // Esc, backdrop dismissal, and Refuse all mean no; only Allow once returns "yes".
    d.returnValue = "";
    const onAbort = () => d.close("no");
    d.addEventListener(
      "close",
      () => {
        signal?.removeEventListener("abort", onAbort);
        resolve(d.returnValue === "yes");
      },
      { once: true },
    );
    // A call the agent or the person cancelled has nobody waiting on the answer,
    // so the question goes away with it rather than staying up to be allowed.
    signal?.addEventListener("abort", onAbort, { once: true });
    d.showModal();
  });
}

// ---- registration -----------------------------------------------------------
//
// Four traps live in here, all measured rather than read from a spec:
//
//  - registerTool returns a Promise and REJECTS ASYNCHRONOUSLY, so a synchronous
//    try/catch reports success on a registration that never happened.
//  - inputSchema is asymmetric: it must be passed as an object and reads back as
//    a JSON string, so a schema round-tripped through getTools() cannot be
//    re-registered without parsing it first.
//  - duplicate names are rejected outright and there is NO unregisterTool and no
//    working AbortSignal, so the catalog is append-only for the document's life.
//    Registration checks the catalog first and still catches the race.
//  - a throwing execute rejects the caller with a generic message, so a tool that
//    wants to explain itself has to return isError instead of throwing.

type ToolDef = {
  name: string;
  description: string;
  inputSchema?: unknown;
  annotations?: Record<string, unknown>;
  writes?: boolean;
  execute: (args: any, signal?: AbortSignal) => unknown;
};

function claims(def: Pick<ToolDef, "annotations" | "writes">) {
  const annotations = def.annotations || { readOnlyHint: true };
  // Default to the server reading: a /mcp tool that is not read-only is one that
  // persists something. A page tool that only drives the UI passes writes:false
  // explicitly and keeps its honest readOnlyHint:false.
  const writes = def.writes === undefined ? annotations.readOnlyHint === false : def.writes === true;
  return { annotations, writes };
}

/** The description the browser receives: the tool's own plus its safety line. */
export function registeredDescription(def: Pick<ToolDef, "description" | "annotations" | "writes">): string {
  const { annotations, writes } = claims(def);
  return def.description + safetyNote(annotations, writes);
}

export async function registerTool(def: ToolDef): Promise<"registered" | "taken" | "unsupported" | "failed"> {
  if (!MC) return "unsupported";
  const { annotations, writes } = claims(def);

  let schema = def.inputSchema;
  /* oxlint-disable-next-line no-restricted-syntax -- this IS the I/O
     boundary. inputSchema arrives as an object from /mcp and as a JSON string
     from getTools(), and telling those apart is the whole job of this branch. */
  if (typeof schema === "string") {
    // A schema read back out of getTools() is a JSON string. Re-registering one
    // without this throws "Failed to convert value to 'object'".
    try {
      schema = JSON.parse(schema);
    } catch (e) {
      schema = undefined;
    }
  }

  const tool: ModelContextToolInit = {
    name: def.name,
    description: registeredDescription(def),
    // A UI-only page tool is honestly not read-only, yet repainting the Lens
    // window is not a consequence worth a prompt, so `consequentialHint`
    // follows `writes` rather than `readOnlyHint`.
    annotations: {
      readOnlyHint: annotations.readOnlyHint !== false,
      untrustedContentHint: annotations.untrustedContentHint === true,
      consequentialHint: writes,
    },
    // The second argument is per execution: { signal } aborts when the agent or
    // the person cancels this call (Modern Web Guidance, agentic-javascript-
    // tools, 2026-11-20). An engine that passes none leaves it undefined.
    execute: async (args: any, options?: { signal?: AbortSignal }) => {
      const started = performance.now();
      const signal = options?.signal;
      let gated = false;
      try {
        if (writes) {
          gated = true;
          const allowed = await gate(def.name, args || {}, signal);
          signal?.throwIfAborted();
          if (!allowed) {
            record(def.name, started, "refused", gated);
            // isError rather than throw: a throw reaches the agent as "the script
            // function threw an error", which loses the one fact that matters.
            return {
              content: [{ type: "text", text: "Refused by the person at the keyboard. This tool writes data, so it needs their consent and did not get it." }],
              isError: true,
            };
          }
        }
        const out = await def.execute(args || {}, signal);
        signal?.throwIfAborted();
        record(def.name, started, "ok", gated);
        return out;
      } catch (error) {
        // A cancelled call rethrows so the caller sees the abort itself; nobody
        // is left to read an isError result.
        if (signal?.aborted) {
          record(def.name, started, "cancelled", gated);
          throw signal.reason;
        }
        record(def.name, started, "failed", gated);
        const message = (error instanceof Error && error.message) || String(error);
        return { content: [{ type: "text", text: "Tool failed: " + message }], isError: true };
      }
    },
  };
  if (schema) tool.inputSchema = schema;

  try {
    const taken = (await listTools()).some((t) => t.name === def.name);
    if (taken) return "taken";
    await MC.registerTool(tool);
    registered += 1;
    notify();
    return "registered";
  } catch (error) {
    // The catalog is shared with whatever the edge injected, so losing a race
    // for a name is an expected outcome rather than a fault.
    const message = (error instanceof Error && error.message) || "";
    return /Duplicate tool name/i.test(message) ? "taken" : "failed";
  }
}

// ---- the site's own /mcp tools ----------------------------------------------

async function callSiteTool(name: string, args: Record<string, unknown>, signal?: AbortSignal) {
  const response = await fetch("/mcp", {
    method: "POST",
    signal,
    headers: {
      "content-type": "application/json",
      // Both framings, because a Streamable HTTP server may answer either and
      // some refuse a JSON-only Accept outright. Same reasoning as doors.ts.
      accept: "application/json, text/event-stream",
      "Mcp-Method": "tools/call",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++seq, method: "tools/call", params: { name, arguments: args || {}, _meta: META } }),
  });
  const payload = await response.json();
  if (payload && payload.error) {
    return { content: [{ type: "text", text: String(payload.error.message || "the server refused the call") }], isError: true };
  }
  return payload ? payload.result : { content: [], isError: true };
}

// The four fields registration reads, as a hashed immutable file, so only the
// first page of a visit downloads them. tools/gen-mcp-cards.ts projects it from
// the server's own registry. A tools/list answer is a POST reply, which no
// browser reuses: 15.6 KB of brotli on every document (measured 2026-12-26). It
// stays as the one fallback, for a page whose file the last deploy replaced.
async function siteCatalog() {
  try {
    const response = await fetch("/webmcp-tools.json");
    if (response.ok) return await response.json();
  } catch (error) {
    /* a dropped or cut-off file asks the server, below */
  }
  const response = await fetch("/mcp", {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "Mcp-Method": "tools/list" },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++seq, method: "tools/list", params: { _meta: META } }),
  });
  const payload = await response.json();
  return (payload && payload.result && payload.result.tools) || [];
}

/**
 * Register every tool `/mcp` advertises, carrying the annotations the browser
 * would otherwise drop. Returns a per-outcome tally.
 * */
export async function registerSiteTools(): Promise<{ registered: string[]; taken: string[]; failed: string[] }> {
  const out: { registered: string[]; taken: string[]; failed: string[] } = { registered: [], taken: [], failed: [] };
  if (!MC) return out;
  let tools: any[] = [];
  try {
    tools = await siteCatalog();
  } catch (error) {
    return out;
  }
  for (const tool of tools) {
    const outcome = await registerTool({
      name: tool.name,
      description: tool.description,
      inputSchema: tool.inputSchema,
      annotations: tool.annotations || {},
      execute: (args, signal) => callSiteTool(tool.name, args, signal),
    });
    if (outcome === "registered") out.registered.push(tool.name);
    else if (outcome === "taken") out.taken.push(tool.name);
    else if (outcome === "failed") out.failed.push(tool.name);
  }
  return out;
}

/** Idle entry point. nav.js calls this once per document. */
export async function boot() {
  if (!MC) return null;
  return registerSiteTools();
}
