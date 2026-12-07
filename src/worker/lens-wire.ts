import { span } from "./lib/trace.ts";
import { BOT_UA } from "./lib/botauth.ts";
// lens.ts does not import this file, so the edge runs one way and there is no
// cycle. The route's validation, cache, budgets and span are lens-pipeline.ts's;
// the SSRF guard it validates through is lib/public-fetch.ts's, never a copy.
import { BROWSER_FREE_PLAN } from "./lens.ts";
import { defineLens, lensErrorText } from "./lens-pipeline.ts";
import { EXECUTION_PROBE } from "./lib/agent-execution.ts";
import { WEBMCP_PROBE, readWebmcpProbe } from "./lib/agent-webmcp.ts";
import { asText } from "./lib/parse.ts";

const CDP_BASE = "https://localhost/v1/devtools/browser";

// Wall-clock ceilings. The navigate wait is generous because the point of the
// lens is late-firing third parties, and the settle window after the load event
// is what catches the analytics beacons that fire on load. Both are well inside
// the isolate's budget; the binding's own CDP timeout is 30s.
export const WIRE_TIMING = {
  cdpCommandMs: 20000,
  navigateMs: 20000,
  settleAfterLoadMs: 2500,
  hardCapMs: 28000,
};

// KV, 6h, the same reasoning /lens/shot wrote down: on a ten-minute-a-day
// allowance a MISS costs a slice of the account's budget while a stale
// waterfall costs a slightly old picture of a page that mostly did not change.
const WIRE_CACHE_TTL = 21600;

// How many individual requests travel in the payload. The SUMMARY is computed
// over every request; this caps only the itemised list, because a page that
// fires 300 requests needs its totals more than it needs 300 rows.
const WIRE_MAX_ROWS = 60;

// ── pure summariser ────────────────────────────────────────────────────────
// Split out from the transport on purpose: this half is a pure function of a
// CDP event array, so the contract suite can exercise the interesting logic
// without a browser, a binding, or a network. Everything below the transport line needs
// workerd; everything above it does not.

// Registrable-domain-ish grouping. Deliberately NOT a public-suffix list: PSL is
// ~250KB against a bundle already over budget, and the claim this makes is
// "same site as the page" rather than "same registrable domain", which the
// last-two-labels heuristic gets right for the cases a reader looks at. It is
// wrong for multi-label suffixes (foo.co.uk vs bar.co.uk read as one site), so
// the payload reports HOSTS as the primary fact and the grouping as a
// convenience. Say what a number is worth rather than overstating it.
export function siteOf(hostname) {
  const parts = String(hostname || "")
    .toLowerCase()
    .split(".")
    .filter(Boolean);
  if (parts.length <= 2) return parts.join(".");
  const twoLevelSuffix = /^(co|com|org|net|gov|edu|ac)\.[a-z]{2}$/.test(parts.slice(-2).join("."));
  return parts.slice(twoLevelSuffix ? -3 : -2).join(".");
}

function hostOf(url) {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return "";
  }
}

// CDP resource types are Chrome's own vocabulary and there are ~20 of them. The
// page's cost story needs about six, so the rest fold into "other" rather than
// producing a histogram with a long tail of ones.
const TYPE_BUCKETS = {
  Document: "document",
  Stylesheet: "css",
  Script: "js",
  Image: "image",
  Font: "font",
  XHR: "xhr",
  Fetch: "xhr",
  Media: "media",
  Manifest: "other",
  TextTrack: "other",
  EventSource: "xhr",
  WebSocket: "other",
  Ping: "beacon",
  CSPViolationReport: "beacon",
  Preflight: "other",
  Other: "other",
};

export function bucketFor(cdpType) {
  return TYPE_BUCKETS[cdpType] || "other";
}

// Build one row per request id, folding the four events that describe the same
// request into a single record. Ordering is by the CDP timestamp on the
// requestWillBeSent, which is monotonic within a session, so the list reads as
// the actual load order rather than as event-arrival order.
export function summariseWire(events, pageUrl) {
  const pageHost = hostOf(pageUrl);
  const pageSite = siteOf(pageHost);
  const byId = new Map();

  for (const ev of events) {
    const p = ev.params || {};
    const id = p.requestId;
    if (!id) continue;
    const row = byId.getOrInsertComputed(id, () => ({ id, bytes: 0, status: null, cached: false, failed: false }));

    switch (ev.method) {
      case "Network.requestWillBeSent": {
        // A redirect arrives as a SECOND requestWillBeSent on the same id
        // carrying redirectResponse. Overwriting would lose the first hop and
        // undercount both the request and its bytes, so the hop is counted and
        // the row moves on to the destination.
        if (p.redirectResponse && row.url) {
          row.redirects = (row.redirects || 0) + 1;
        }
        row.url = p.request?.url || row.url;
        row.method = p.request?.method || row.method;
        row.type = bucketFor(p.type);
        if (row.t0 == null) row.t0 = p.timestamp;
        break;
      }
      case "Network.responseReceived":
        row.status = p.response?.status ?? row.status;
        row.mime = p.response?.mimeType || row.mime;
        row.protocol = p.response?.protocol || row.protocol;
        row.type = bucketFor(p.type) || row.type;
        if (p.response?.fromDiskCache || p.response?.fromServiceWorker) row.cached = true;
        break;
      case "Network.requestServedFromCache":
        row.cached = true;
        break;
      case "Network.loadingFinished":
        // encodedDataLength on loadingFinished is the WIRE size, which is the
        // number this lens is about. response.encodedDataLength counts headers
        // only and would report a 400KB image as a few hundred bytes.
        row.bytes = p.encodedDataLength || row.bytes || 0;
        row.t1 = p.timestamp;
        break;
      case "Network.loadingFailed":
        // NOT every loadingFailed is a failure, and getting this wrong was
        // measured rather than imagined: on our own homepage 2026-08-11, the
        // `/hit?tick=1` beacon answered 204 and THEN reported
        // `net::ERR_ABORTED`, because a fire-and-forget fetch nobody awaits is
        // cancelled at teardown. Counting that as a failure put "1 failed" on a
        // page where nothing failed.
        //
        // So the discriminator is whether a response ever arrived. Status set
        // means the server answered and the body was cut short or the caller
        // walked away, which devtools itself renders as "(canceled)". No status
        // means the request genuinely did not complete.
        if (row.status != null || p.canceled) {
          row.aborted = true;
        } else {
          row.failed = true;
        }
        row.error = p.blockedReason ? "blocked: " + p.blockedReason : p.errorText || "failed";
        row.t1 = p.timestamp;
        break;
      default:
        break;
    }
  }

  const rows = [...byId.values()].filter((r) => r.url && !r.url.startsWith("data:")).sort((a, b) => (a.t0 ?? 0) - (b.t0 ?? 0));

  const dataUris = [...byId.values()].filter((r) => r.url && r.url.startsWith("data:")).length;

  const hosts = new Map();
  // Filled per resource type as the waterfall is walked, so the key set is not
  // knowable from the initializer.
  const byType: Record<string, { count: number; bytes: number }> = {};
  let bytes = 0,
    thirdBytes = 0,
    thirdCount = 0,
    cached = 0,
    failed = 0,
    aborted = 0;

  for (const r of rows) {
    const host = hostOf(r.url);
    const third = siteOf(host) !== pageSite;
    r.host = host;
    r.third = third;
    r.ms = r.t0 != null && r.t1 != null ? Math.round((r.t1 - r.t0) * 1000) : null;

    bytes += r.bytes;
    if (third) {
      thirdBytes += r.bytes;
      thirdCount++;
    }
    if (r.cached) cached++;
    if (r.failed) failed++;
    if (r.aborted) aborted++;

    const t = r.type || "other";
    byType[t] = byType[t] || { count: 0, bytes: 0 };
    byType[t].count++;
    byType[t].bytes += r.bytes;

    const h = hosts.getOrInsertComputed(host, () => ({ host, count: 0, bytes: 0, third }));
    h.count++;
    h.bytes += r.bytes;
  }

  const hostList = [...hosts.values()].sort((a, b) => b.bytes - a.bytes || b.count - a.count);

  return {
    pageHost,
    pageSite,
    requests: rows.length,
    dataUris,
    bytes,
    thirdParty: {
      requests: thirdCount,
      bytes: thirdBytes,
      // The headline. Guarded against a zero-byte load so the demo never shows
      // NaN% on a page that failed to fetch anything.
      bytesPct: bytes > 0 ? Math.round((thirdBytes / bytes) * 100) : 0,
      requestsPct: rows.length > 0 ? Math.round((thirdCount / rows.length) * 100) : 0,
      hosts: hostList.filter((h) => h.third).length,
    },
    hosts: hostList.slice(0, 25),
    hostTotal: hostList.length,
    byType,
    cached,
    failed,
    aborted,
    truncated: rows.length > WIRE_MAX_ROWS,
    rows: rows.slice(0, WIRE_MAX_ROWS).map((r) => ({
      url: r.url.length > 160 ? r.url.slice(0, 160) + "…" : r.url,
      host: r.host,
      third: r.third,
      type: r.type,
      status: r.status,
      bytes: r.bytes,
      ms: r.ms,
      protocol: r.protocol,
      cached: r.cached || undefined,
      failed: r.failed || undefined,
      aborted: r.aborted || undefined,
      error: r.error,
      redirects: r.redirects,
    })),
  };
}

// ── transport ──────────────────────────────────────────────────────────────

// A minimal CDP client over the binding's WebSocket. Replies are matched by the
// id we assigned; anything with a `method` is an event and goes in the log.
// `sessionId` on a frame addresses the attached page target (flatten mode).
function cdpClient(ws) {
  let nextId = 1;
  const pending = new Map();
  const events = [];
  let closed = null;

  ws.addEventListener("message", (ev) => {
    let msg;
    try {
      msg = JSON.parse(asText(ev.data, ""));
    } catch {
      return;
    }
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) reject(new Error(msg.error.message || "CDP error"));
      else resolve(msg.result);
      return;
    }
    if (msg.method) events.push(msg);
  });
  // A socket that dies mid-navigation must reject every outstanding command
  // rather than let them all sit until their individual timeouts, which would
  // hold the isolate open for 20s per pending call for no reason.
  const die = (why) => {
    closed = closed || new Error(why);
    for (const [, { reject }] of pending) reject(closed);
    pending.clear();
  };
  ws.addEventListener("close", () => die("CDP socket closed"));
  ws.addEventListener("error", () => die("CDP socket error"));

  // The result is Record<string, any> rather than a narrower shape, on purpose.
  // CDP returns a different payload per method across 54 domains, so the honest
  // alternatives are hand-written types for each one (fiction that rots the
  // first time Chrome revises a domain) or an open record at the boundary. The
  // callers below read one or two fields each and guard for absence.
  const send = (method: string, params?: unknown, sessionId?: string) =>
    new Promise<Record<string, any>>((resolve, reject) => {
      if (closed) {
        reject(closed);
        return;
      }
      const id = nextId++;
      pending.set(id, { resolve, reject });
      // sessionId is OPTIONAL on the wire: a browser-level command carries none,
      // and a page-level one must. Declared so the conditional assign type-checks.
      const frame: { id: number; method: string; params: unknown; sessionId?: string } = { id, method, params: params || {} };
      if (sessionId) frame.sessionId = sessionId;
      try {
        ws.send(JSON.stringify(frame));
      } catch (e) {
        pending.delete(id);
        reject(e);
        return;
      }
      setTimeout(() => {
        if (pending.delete(id)) reject(new Error(`CDP timeout: ${method}`));
      }, WIRE_TIMING.cdpCommandMs);
    });

  // Resolves on the first matching event, or on timeout WITHOUT throwing: a page
  // that never fires its load event is a real page with a real waterfall, and
  // refusing to report it would throw away the observation we just paid for.
  const waitFor = (method, ms) =>
    new Promise((resolve) => {
      const seen = events.find((e) => e.method === method);
      if (seen) {
        resolve(seen);
        return;
      }
      const t = setTimeout(() => {
        ws.removeEventListener("message", onMsg);
        resolve(null);
      }, ms);
      function onMsg(ev) {
        let m;
        try {
          m = JSON.parse(ev.data);
        } catch {
          return;
        }
        if (m.method === method) {
          clearTimeout(t);
          ws.removeEventListener("message", onMsg);
          resolve(m);
        }
      }
      ws.addEventListener("message", onMsg);
    });

  return { send, waitFor, events };
}

const sleep = (ms) =>
  new Promise((r) => {
    setTimeout(r, ms);
  });

type PageCdpSend = (method: string, params?: unknown) => Promise<Record<string, any>>;

// These domains have no ordering edge between them; all four only need to be
// ready before Page.navigate. Pairing their enables removes two CDP round trips
// from every uncached wire run while keeping the required-vs-optional boundary:
// Network/Page still reject the run, Runtime/Log merely neutralize execution.
export async function enableWireDomains(send: PageCdpSend) {
  await Promise.all([send("Network.enable", {}), send("Page.enable", {})]);
  const execution = await Promise.allSettled([send("Runtime.enable", {}), send("Log.enable", {})]);
  return execution.every((result) => result.status === "fulfilled");
}

// A minted CDP session as a resource, so `await using` owns its teardown. The
// DELETE is awaited rather than fired and forgotten: a leaked session holds one
// of three concurrent slots and blacks out every browser lens on the site.
// A failed DELETE is swallowed, because a disposer that throws would replace
// the run's own result or error with a cleanup failure.
function cdpSession(env, sessionId: string) {
  return {
    async [Symbol.asyncDispose]() {
      try {
        await env.BROWSER.fetch(`${CDP_BASE}/${sessionId}`, { method: "DELETE" });
      } catch (_e) {
        // A failed DELETE leaves the session to Browser Run's idle timeout.
      }
    },
  };
}

// What one session hands back: our own browser budget spent, a session that
// never reached the page, or the page's events. The `?: never` keys keep
// `out.budget` and `out.error` readable on every variant.
type WireExecution = {
  ran: true;
  engine: "chromium-cdp";
  pageErrors: number;
  consoleErrors: number;
  firstError?: string;
  totalImages?: number;
  brokenImages?: number;
  /** The rest of EXECUTION_PROBE's census, passed through to the payload. */
  [field: string]: unknown;
};
export type WireSession =
  | { budget: true; error?: never }
  | { budget?: never; error: string; detail?: string; status?: number }
  | {
      budget?: never;
      error?: never;
      events: unknown[];
      navMs: number;
      loadFired: boolean;
      uaApplied: boolean;
      execution: WireExecution | null;
      webmcp: ReturnType<typeof readWebmcpProbe>;
      sessionId: string;
    };

// Open a session, drive one navigation, return the raw events. Every exit path
// after the session exists runs the DELETE, and the socket closes before it.
// Disposal runs in reverse declaration order, so the order is written once,
// in the order the two resources were acquired.
export async function runWireSession(env, url): Promise<WireSession> {
  const created = await env.BROWSER.fetch(CDP_BASE, { method: "POST" });
  if (created.status === 429) return { budget: true };
  if (!created.ok) {
    let detail = "";
    try {
      detail = (await created.text()).slice(0, 200);
    } catch (_e) {
      // An unreadable error body leaves detail empty; the status still goes in the report.
    }
    return { error: `Browser Run refused a CDP session (${created.status}).`, detail, status: created.status };
  }
  const { sessionId } = await created.json();
  if (!sessionId) return { error: "Browser Run returned no sessionId." };

  await using _session = cdpSession(env, sessionId);

  const wsRes = await env.BROWSER.fetch(`${CDP_BASE}/${sessionId}`, { headers: { Upgrade: "websocket" } });
  const ws = wsRes.webSocket;
  if (!ws) return { error: `Browser Run did not upgrade to a CDP WebSocket (status ${wsRes.status}).` };
  ws.accept();
  // workerd's WebSocket carries no Symbol.dispose of its own (checked
  // 2026-10-01 on workerd 2026-09-26), so the close is wrapped here.
  using _socket = {
    [Symbol.dispose]() {
      try {
        ws.close(1000, "done");
      } catch (_e) {
        // close throws on a socket the far end already closed, which is the state this wants.
      }
    },
  };
  const cdp = cdpClient(ws);

  const { targetInfos } = await cdp.send("Target.getTargets");
  const page = (targetInfos || []).find((t) => t.type === "page");
  if (!page) return { error: "The CDP session exposed no page target." };
  const { sessionId: pageSession } = await cdp.send("Target.attachToTarget", { targetId: page.targetId, flatten: true });

  // Identify honestly, exactly like every other outbound fetch on this site.
  // A page that wants to refuse AadharshBot must be able to see it is
  // AadharshBot; a stealth crawl would make this lens a lie about itself.
  //
  // Tolerated rather than awaited-or-die: the override is deprecated in favour
  // of Emulation.setUserAgentOverride and the two have swapped primacy before,
  // so a binding that drops it should cost the honest UA string and not the
  // whole observation. `uaApplied` carries the fact into the payload instead of
  // letting the page silently claim an identity it did not send.
  let uaApplied = true;
  try {
    await cdp.send("Network.setUserAgentOverride", { userAgent: BOT_UA }, pageSession);
  } catch (_e) {
    try {
      await cdp.send("Emulation.setUserAgentOverride", { userAgent: BOT_UA }, pageSession);
    } catch (_e2) {
      uaApplied = false;
    }
  }
  // Runtime and Log carry the EXECUTION evidence, and both are enabled before
  // the navigation because an exception thrown during load is the interesting
  // case. This costs no extra browser instance and no extra minute: it is the
  // session this lens already opens, answering two more questions on the way
  // past. `agentScripts` and `agentMedia` in the readiness rubric are fed from
  // here, and they are the two questions a declaration audit structurally
  // cannot answer.
  //
  // Tolerated rather than awaited-or-die, exactly like the UA override above.
  // A binding that refuses either domain should cost the execution checks and
  // leave them neutral, not lose the whole request waterfall this route
  // exists for.
  const execDomains = await enableWireDomains((method, params) => cdp.send(method, params, pageSession));

  const t0 = Date.now();
  await cdp.send("Page.navigate", { url }, pageSession);
  const loaded = await cdp.waitFor("Page.loadEventFired", WIRE_TIMING.navigateMs);
  // The settle window is where the third parties this lens exists to count
  // actually show up: beacons and tag managers fire ON load, so stopping at
  // the load event would systematically under-report the thing being measured.
  await sleep(Math.min(WIRE_TIMING.settleAfterLoadMs, Math.max(0, WIRE_TIMING.hardCapMs - (Date.now() - t0))));

  // The census runs AFTER the settle window on purpose: an image that has not
  // finished loading yet reports naturalWidth 0 and is not broken, so probing
  // at the load event would invent failures. EXECUTION_PROBE only counts an
  // image once `complete` is true.
  let execution: WireExecution | null = null;
  if (execDomains) {
    try {
      const r = await cdp.send("Runtime.evaluate", { expression: EXECUTION_PROBE, returnByValue: true, awaitPromise: false }, pageSession);
      const raw = r && r.result && asText(r.result.value) !== null ? JSON.parse(r.result.value) : null;
      if (raw && !raw.probeError) {
        // Uncaught errors, counted off the events this session already
        // collected. Runtime.exceptionThrown is the page's own throw;
        // Log.entryAdded at error level catches what the console reports
        // without an exception object, which is how Kitesurf reports a
        // callback that threw inside requestAnimationFrame.
        const thrown = cdp.events.filter((e) => e.method === "Runtime.exceptionThrown");
        const logged = cdp.events.filter((e) => e.method === "Log.entryAdded" && e.params && e.params.entry && e.params.entry.level === "error");
        const first = thrown[0]
          ? String((thrown[0].params && thrown[0].params.exceptionDetails && thrown[0].params.exceptionDetails.text) || "").slice(0, 120)
          : logged[0]
            ? String(logged[0].params.entry.text || "").slice(0, 120)
            : "";
        execution = { ran: true, engine: "chromium-cdp", pageErrors: thrown.length, consoleErrors: logged.length, firstError: first || undefined, ...raw };
      }
    } catch (_e) {
      execution = null;
    }
  }

  // The browser-local tool catalog, read from the SAME session. A page's
  // WebMCP tools exist only once its own script has run, so this is the one
  // place on the site that can see them at all; every other tool reading here
  // fetches /mcp, which is a different catalog belonging to the server.
  //
  // awaitPromise is the load-bearing option: getTools() is async, and without
  // it the evaluate resolves to a pending Promise handle and the catalog reads
  // as empty on every origin, which is indistinguishable from a site that has
  // no tools.
  let webmcp: ReturnType<typeof readWebmcpProbe> = null;
  if (execDomains) {
    try {
      const w = await cdp.send("Runtime.evaluate", { expression: WEBMCP_PROBE, returnByValue: true, awaitPromise: true }, pageSession);
      const value = w && w.result ? asText(w.result.value) : null;
      webmcp = value === null ? null : readWebmcpProbe(JSON.parse(value));
      // The engine label has to come from CDP rather than from the page. This
      // route overrides navigator.userAgent to AadharshBot, so the in-page
      // value is our own mask and would report the browser as a crawler.
      if (webmcp) {
        try {
          const ver = await cdp.send("Browser.getVersion");
          const product = ver && asText(ver.product);
          if (product) webmcp = { ...webmcp, engine: product.slice(0, 120) };
        } catch (_e) {
          /* an engine we cannot name is still a result */
        }
      }
    } catch (_e) {
      webmcp = null;
    }
  }

  return { events: cdp.events, navMs: Date.now() - t0, loadFired: Boolean(loaded), uaApplied, execution, webmcp, sessionId };
}

// ── route ──────────────────────────────────────────────────────────────────

// A CDP session is a real browser instance on the account-wide allowance, so
// this is a "cdp" browser lens: the pipeline refuses with a 503 when the
// binding cannot open one, and bills the shared browser budget after the
// per-IP one.
const LENS_WIRE = defineLens({
  span: "lens.wire",
  budget: "wire",
  browser: "cdp",
  targets: (params: URLSearchParams) => params.get("url") || "",
  cache: { prefix: "lens:wire:", ttl: WIRE_CACHE_TTL },
  run: async ({ target, env, span: s }) => {
    let out: WireSession;
    try {
      out = await span("lens.wire.session", () => runWireSession(env, target));
    } catch (e) {
      s.setAttribute("lens.error", lensErrorText(e));
      return { ok: false, status: 502, outcome: "session_threw", payload: { ok: false, error: "The CDP session failed: " + lensErrorText(e) } };
    }

    // Our own budget, not the target site's fault. /lens/shot already made this
    // correction and the reasoning transfers exactly: on the free plan this is
    // the single most likely non-success here.
    if (out.budget) {
      return {
        ok: false,
        status: 429,
        outcome: "browser_budget_spent",
        payload: {
          ok: false,
          error: `Browser Run is rate-limited right now (free plan: one new browser every 20s, ${BROWSER_FREE_PLAN.perDayMinutes} min/day account-wide). Every other lens still works.`,
        },
      };
    }
    if (out.error !== undefined) {
      if (out.status) s.setAttribute("http.response.status_code", out.status);
      return { ok: false, status: 502, outcome: "session_failed", payload: { ok: false, error: out.error, detail: out.detail } };
    }

    const summary = summariseWire(out.events, target);
    const payload = {
      ok: true,
      url: target,
      fetchedBy: "Cloudflare Browser Run (CDP)",
      engine: "chromium-cdp",
      navMs: out.navMs,
      // A page that never fired load is still reported, and says so, rather than
      // being thrown away after the budget was already spent on it.
      loadFired: out.loadFired,
      identifiedAs: out.uaApplied ? BOT_UA : null,
      // The execution evidence the readiness rubric's `execution` category
      // consumes. Null when the probe could not run, which keeps those checks
      // neutral rather than turning our own failure into the site's fail.
      execution: out.execution || null,
      // The browser-local tool catalog. Null when the probe could not run, and
      // `{present:false}` when it ran and the page registered nothing: those are
      // different claims and this surface must not collapse them.
      webmcp: out.webmcp || null,
      ...summary,
    };

    s.setAttribute("lens.wire_requests", summary.requests);
    s.setAttribute("lens.wire_bytes", summary.bytes);
    s.setAttribute("lens.wire_third_pct", summary.thirdParty.bytesPct);
    s.setAttribute("lens.wire_hosts", summary.hostTotal);
    // Attributes follow the pipeline rule: an undefined value is SKIPPED, never
    // coerced. A scan with no execution evidence records nothing here rather
    // than a zero that reads like a clean page.
    if (out.execution) {
      s.setAttribute("lens.exec_script_errors", (out.execution.consoleErrors || 0) + (out.execution.pageErrors || 0));
      s.setAttribute("lens.exec_images_broken", out.execution.brokenImages || 0);
      s.setAttribute("lens.exec_images_total", out.execution.totalImages || 0);
    }
    if (out.webmcp && out.webmcp.present === true) {
      s.setAttribute("lens.webmcp_tools", out.webmcp.count || 0);
      s.setAttribute("lens.webmcp_write", out.webmcp.write || 0);
    }
    // `fromCache`, NEVER `cached`, on the response the pipeline builds. The
    // summary already owns `cached` as the number of the TARGET's requests the
    // browser served from ITS cache, and spelling the hit flag the same way
    // overwrote that count with a boolean: the pane rendered "true served from
    // cache". Two different subjects, so two different keys.
    return { ok: true, value: payload };
  },
});

export function handleLensWire(request, env, ctx, url = new URL(request.url)) {
  return LENS_WIRE.handle(request, env, ctx, url);
}
