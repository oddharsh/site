// lens-webmcp.js — the lightweight WebMCP catalog for /lens.
//
// Discovery must happen before a person touches the page, but discovery does
// not need the 80+ KiB Lens application. This module registers the six stable
// definitions while the server-rendered shell is idle. When a tool runs (or a
// visitor interacts), lens-boot.js hydrates lens.js and passes this module into
// lens.connectWebMcp() so live closure-backed handlers are installed directly.

export const views = Object.freeze(["both", "human", "machine", "browser", "delta"]);
export const optIn = Object.freeze(["reader", "wire", "tools", "nlweb", "markdown"]);
export const switches = Object.freeze(["markdown", "semantic", "contract", "authority", "receipt", "dictionary", "ech"]);

export type LensWebMcpHandlers = Record<string, (args: any) => unknown>;
export type LensWebMcpBridge = {
  installHandlers: (next: LensWebMcpHandlers) => void;
  readonly views: readonly string[];
  readonly optIn: readonly string[];
  readonly switches: readonly string[];
};

let loadClient: null | (() => Promise<unknown>) = null;

let handlers: null | LensWebMcpHandlers = null;

/** The full client installs its closure-backed handlers here after hydration. */
export function installHandlers(next: LensWebMcpHandlers) {
  handlers = next;
}

async function execute(name, args) {
  if (!loadClient) throw new Error("The Lens client loader is unavailable.");
  await loadClient();
  const handler = handlers && handlers[name];
  if (!handler) throw new Error("The Lens client did not publish the " + name + " handler.");
  return handler(args);
}

const proxy = (name) => (args) => execute(name, args);

/** Register the catalog without hydrating the full Lens application. */
export async function boot(load) {
  loadClient = load;
  const wm = await import("/webmcp.js");
  if (!wm.available()) return;

  // The server-rendered tab row is the source of truth for which lenses this
  // document exposes. Reading it keeps the early schema aligned without
  // copying LENS_TAB_LABELS into a third client module.
  const tabs = [...document.querySelectorAll(".lx-tab")].map((tab) => tab.getAttribute("data-lens")).filter((tab) => tab);

  // Sequential, because each registration reads the shared catalog to check
  // the name is free and a parallel burst races itself for it.
  for (const def of pageTools(tabs)) await wm.registerTool(def);
}

/** The page tools for the lens tabs this document exposes. Pure, so a test can measure them. */
export function pageTools(tabs) {
  // Every handler answers with wmScreen(), which carries the scanned site's
  // final URL and Content-Type, so even lens_read_screen returns text a third
  // party chose. Hence untrustedContentHint on all six.
  const defs = [
    {
      name: "lens_scan",
      description:
        "Scan a URL in the Lens window on this page, the one the person is watching. The panes repaint as it runs and this returns once the scan has settled. Prefer lens_inspect when you only want the data: that one answers you privately and leaves the screen alone. Use this one when the person should SEE what you found.",
      inputSchema: { type: "object", properties: { url: { type: "string", description: "an absolute http(s) URL" } }, required: ["url"] },
      annotations: { readOnlyHint: false, idempotentHint: false, openWorldHint: true, untrustedContentHint: true },
      writes: false,
      execute: proxy("lens_scan"),
    },
    {
      name: "lens_compare_onscreen",
      description:
        "Put two URLs through the same rubric side by side, in the Lens window on this page. Returns the comparison and leaves it on screen. The head-to-head costs a tighter per-visitor budget than a single scan, so do not loop it.",
      inputSchema: { type: "object", properties: { left: { type: "string" }, right: { type: "string" } }, required: ["left", "right"] },
      annotations: { readOnlyHint: false, idempotentHint: false, openWorldHint: true, untrustedContentHint: true },
      writes: false,
      execute: proxy("lens_compare_onscreen"),
    },
    {
      name: "lens_show",
      description:
        "Change what the Lens window is displaying. `pane` picks the split (" +
        views.join(", ") +
        ") and `tab` picks which machine lens is open (" +
        tabs.join(", ") +
        "). This only moves the view. Five tabs hold nothing until somebody pays for the fetch, so follow it with lens_run_tab when the pane comes back empty.",
      inputSchema: { type: "object", properties: { pane: { type: "string", enum: views }, tab: { type: "string", enum: tabs } } },
      annotations: { readOnlyHint: false, idempotentHint: true, openWorldHint: false, untrustedContentHint: true },
      writes: false,
      execute: proxy("lens_show"),
    },
    {
      name: "lens_run_tab",
      description:
        "Pay for one opt-in machine tab and wait for it: reader (a third-party extractor's article guess), wire (every request the page makes, in a real browser), tools (the origin's MCP catalog), nlweb (send `query` to the origin's /ask), markdown (what each agent client's Accept header gets). Each is a fresh fetch from this visitor's budget. Needs a scan on screen.",
      inputSchema: {
        type: "object",
        properties: {
          tab: { type: "string", enum: optIn },
          query: { type: "string", description: "nlweb only: the question to ask the origin" },
        },
        required: ["tab"],
      },
      annotations: { readOnlyHint: false, idempotentHint: false, openWorldHint: true, untrustedContentHint: true },
      writes: false,
      execute: proxy("lens_run_tab"),
    },
    {
      name: "lens_read_screen",
      description:
        "Read what the Lens window is showing right now: the URL that was scanned, its status, which pane and machine tab are open, the agent-readiness score, which Delta switches are flipped, and which opt-in tabs already hold data. The one tool here that changes nothing. Call it to find out what the person is looking at before you touch anything.",
      inputSchema: { type: "object", properties: {} },
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false, untrustedContentHint: true },
      writes: false,
      execute: proxy("lens_read_screen"),
    },
    {
      name: "lens_delta",
      description:
        "Flip one of the Delta counterfactual switches and repaint. Each switch simulates a fix the scanned site has not made (" +
        switches.join(", ") +
        ") and shows what it would have bought. Nothing is sent anywhere: the whole simulation is arithmetic on the scan already on screen.",
      inputSchema: {
        type: "object",
        properties: {
          "switch": { type: "string", enum: switches },
          on: { type: "boolean", description: "omit to toggle" },
        },
        required: ["switch"],
      },
      annotations: { readOnlyHint: false, idempotentHint: true, openWorldHint: false, untrustedContentHint: true },
      writes: false,
      execute: proxy("lens_delta"),
    },
  ];
  return defs;
}
