// whoareyou.js — what the visitor's browser reads about itself on /whoareyou: the
// Edge Trace from /cdn-cgi/trace, then the Registry record from the RDAP service
// of whichever registry holds the trace's IP. The page calls init() from a 2-line
// inline module; nothing here touches the DOM at import time, so the contract test
// imports the parsers under bun (the dotfiles.js pattern).
//
// The Worker asked rdap.arin.net for the registry rows until 2026-12-18 and can't
// any more: ARIN, RIPE and LACNIC refuse the post-quantum-only TLS 1.3 handshake
// that Cloudflare requires of Worker subrequests from 2027-02-02 (probed that day).
// A browser isn't held to that rule. This code ships as its own file because
// inline it pushed /whoareyou past step 5f's first-window budget, which cost the
// page its inlined CSS (15,428 B of brotli against 14,580, measured 2026-12-18).
//
// The RDAP fetch is a CORS simple request (GET, no custom headers), so no preflight
// meets ARIN's 303 to the registry that holds the block, and all 5 registries send
// Access-Control-Allow-Origin * (checked 2026-12-18). src/worker/lib/csp-policy.ts
// lists them in connect-src for /whoareyou alone. Failure is reported rather than
// hidden, on a page whose subject is what a request reveals.

export const RDAP_LOOKUP = "https://rdap.arin.net/registry/ip/";

// Local coercions: this module runs in the browser, where src/worker/lib/parse.ts
// can't load, and an RDAP answer is untrusted JSON from a third party.
/* oxlint-disable-next-line no-restricted-syntax -- browser-side boundary parser for RDAP JSON */
const asText = (value: unknown): string | null => (typeof value === "string" && value !== "" ? value : null);
/* oxlint-disable-next-line no-restricted-syntax -- browser-side boundary parser for RDAP JSON */
const asNumber = (value: unknown): number | null => (typeof value === "number" && Number.isFinite(value) ? value : null);
const asList = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const asRecord = (value: unknown): Record<string, unknown> | null =>
  /* oxlint-disable-next-line no-restricted-syntax -- browser-side boundary parser for RDAP JSON */
  value !== null && typeof value === "object" && !Array.isArray(value) ? Object.fromEntries(Object.entries(value)) : null;
const records = (value: unknown) =>
  asList(value).flatMap((item) => {
    const record = asRecord(item);
    return record ? [record] : [];
  });
const day = (value: unknown) => asText(value)?.slice(0, 10) ?? null;

/** The 4 Registry record rows from an RDAP IP network answer (RFC 9083). Each
 *  registry fills a different subset of fields; a missing one reads as null. */
export function rdapFields(answer: unknown) {
  const data = asRecord(answer) ?? {};
  const cidr = records(data.cidr0_cidrs)[0] ?? {};
  const prefix = asText(cidr.v4prefix) ?? asText(cidr.v6prefix);
  const length = asNumber(cidr.length);
  const start = asText(data.startAddress);
  const end = asText(data.endAddress);
  let range: string | null = null;
  if (prefix !== null && length !== null) range = `${prefix}/${length}`;
  else if (start !== null && end !== null) range = `${start} to ${end}`;
  const registrant = records(data.entities).find((entity) => asList(entity.roles).includes("registrant"));
  const fn = asList(asList(registrant?.vcardArray)[1]).find((property) => asList(property)[0] === "fn");
  const event = (action: string) => day(records(data.events).find((entry) => entry.eventAction === action)?.eventDate);
  const registered = event("registration");
  const changed = event("last changed");
  const name = asText(data.name) ?? asText(data.handle);
  const type = asText(data.type);
  return {
    owner: asText(asList(fn)[3]),
    network: name === null ? null : name + (type === null ? "" : ` (${type.toLowerCase()})`),
    range,
    registered: registered === null ? null : registered + (changed !== null && changed !== registered ? ` (changed ${changed})` : ""),
  };
}

const TRACE_PRETTY: Record<string, string> = {
  plaintext: "no, sent in the clear",
  encrypted: "yes (ECH)",
  off: "no",
  on: "yes",
  none: "none",
};

/** The key=value lines of a /cdn-cgi/trace answer. */
export function parseTrace(text: string): Record<string, string> {
  const fields: Record<string, string> = {};
  for (const line of text.trim().split("\n")) {
    const at = line.indexOf("=");
    if (at > 0) fields[line.slice(0, at)] = line.slice(at + 1);
  }
  return fields;
}

function fill(grid: string, attribute: string, fields: Record<string, string | null>): number {
  let missing = 0;
  for (const cell of document.querySelectorAll<HTMLElement>(`#${grid} [${attribute}]`)) {
    const value = fields[cell.getAttribute(attribute) ?? ""] ?? null;
    if (value === null) {
      cell.textContent = "not reported";
      cell.className = "dim";
      missing++;
    } else {
      cell.textContent = value;
    }
  }
  return missing;
}

function unavailable(grid: string, attribute: string) {
  for (const cell of document.querySelectorAll<HTMLElement>(`#${grid} [${attribute}]`)) {
    cell.textContent = "unavailable";
    cell.className = "dim";
  }
}

function note(id: string, text: string) {
  const element = document.getElementById(id);
  if (element) element.textContent = text;
}

function registryUnavailable(why: string) {
  unavailable("rdap-grid", "data-rdap");
  note("rdap-note", `Could not read your registry's record (${why}).`);
}

async function readRegistry(ip: string | undefined) {
  if (!ip) return registryUnavailable("the Edge Trace carried no ip=");
  try {
    const response = await fetch(RDAP_LOOKUP + encodeURIComponent(ip), { credentials: "omit", referrerPolicy: "no-referrer" });
    const host = new URL(response.url).host;
    if (!response.ok) return registryUnavailable(`HTTP ${response.status} from ${host}`);
    fill("rdap-grid", "data-rdap", rdapFields(await response.json()));
    note("rdap-note", `Read from ${host} by your browser at ${new Date().toISOString()}.`);
  } catch (error) {
    registryUnavailable(error instanceof Error ? error.message : String(error));
  }
}

/** Fills the Edge Trace, then the Registry record from the trace's IP. */
export async function init() {
  let trace: Record<string, string>;
  try {
    const response = await fetch("/cdn-cgi/trace", { cache: "no-store" });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    trace = parseTrace(await response.text());
  } catch (error) {
    unavailable("trace-grid", "data-trace");
    note("trace-note", `Could not reach /cdn-cgi/trace (${error instanceof Error ? error.message : String(error)}).`);
    return registryUnavailable("it needs the IP address from the Edge Trace");
  }
  const shown = Object.fromEntries(Object.entries(trace).map(([key, raw]) => [key, TRACE_PRETTY[raw] ?? raw]));
  const missing = fill("trace-grid", "data-trace", shown);
  note(
    "trace-note",
    `Read from /cdn-cgi/trace by your browser at ${new Date().toISOString()}` + (missing ? ` (${missing} field(s) absent from the response)` : "") + ".",
  );
  await readRegistry(trace.ip);
}
