// claims.ts — /claims.json, the verified date behind every present-tense claim.
//
// A sentence that says "currently" is true on some date and silent about
// which. src/worker/claims.json holds one record per such claim, and each
// record says how it was last verified:
//
//   test      a case in tools/tests/contract-claims-hold.test.ts, named
//             "claim <id>". validate runs it on every commit that can reach
//             production, so the claim was verified when the serving version
//             was uploaded, and CF_VERSION_METADATA's timestamp is that date.
//             Only claims about this repository's own code can be this kind.
//   measured  a date someone checked it by hand, and how. It expires
//             MEASURED_MAX_AGE_DAYS later, and contract-every-claim-has-a-
//             fresh-record fails from then until it is re-checked or reworded.
//
// Pages mark the claim word with claimSpan's markup; the infotip fetches this
// file once on the first hover and puts the date on the card. Code comments
// carry `claim: <id>` on the line or the one after, and `bun run claims` lists
// them. The record is the one copy: the span's no-script title, the card and
// the listing all derive from it.

import CLAIMS_JSON from "./claims.json" with { type: "json" };
import { jsonResponse } from "./lib/http.ts";
import { asList, asRecord, asText } from "./lib/parse.ts";
import type { Env } from "./lib/env.ts";

/** How long a hand measurement stays trusted. Six months, chosen 2026-11-30. */
export const MEASURED_MAX_AGE_DAYS = 180;

export type Check = { kind: "test" } | { kind: "measured"; on: string; how: string };
export interface Claim {
  id: string;
  says: string;
  check: Check;
}
export interface Generic {
  file: string;
  text: string;
  why: string;
}

const ID = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const DAY = /^\d{4}-\d{2}-\d{2}$/;

function parseCheck(id: string, raw: unknown): Check {
  const c = asRecord(raw);
  if (!c) throw new Error(`claims.json: ${id} has no check`);
  if (c.kind === "test") return { kind: "test" };
  if (c.kind === "measured") {
    const on = asText(c.on);
    const how = asText(c.how);
    if (!on || !DAY.test(on)) throw new Error(`claims.json: ${id} check.on is not a YYYY-MM-DD date`);
    if (!how) throw new Error(`claims.json: ${id} check.how is empty`);
    return { kind: "measured", on, how };
  }
  throw new Error(`claims.json: ${id} check.kind ${JSON.stringify(c.kind)} is neither "test" nor "measured"`);
}

/** The one parse of the registry; everything else reads its result. */
export function parseClaims(raw: unknown): { claims: Claim[]; generic: Generic[] } {
  const r = asRecord(raw);
  if (!r || !Array.isArray(r.claims) || !Array.isArray(r.generic)) throw new Error("claims.json: needs claims and generic arrays");
  const claims = asList(r.claims).map((entry) => {
    const x = asRecord(entry) ?? {};
    const id = asText(x.id);
    const says = asText(x.says);
    if (!id || !ID.test(id)) throw new Error(`claims.json: ${JSON.stringify(x.id)} is not a kebab-case id`);
    if (!says) throw new Error(`claims.json: ${id} says nothing`);
    return { id, says, check: parseCheck(id, x.check) };
  });
  const generic = asList(r.generic).map((entry) => {
    const x = asRecord(entry) ?? {};
    const file = asText(x.file);
    const text = asText(x.text);
    const why = asText(x.why);
    if (!file || !text || !why) throw new Error(`claims.json: generic entry ${JSON.stringify(entry)} needs file, text and why`);
    return { file, text, why };
  });
  return { claims, generic };
}

export const REGISTRY = parseClaims(CLAIMS_JSON);
export const CLAIMS: ReadonlyMap<string, Claim> = new Map(REGISTRY.claims.map((c) => [c.id, c]));

/** The day a measured record expires, as YYYY-MM-DD. */
export function expiresOn(on: string): string {
  return new Date(Date.parse(`${on}T00:00:00Z`) + MEASURED_MAX_AGE_DAYS * 86_400_000).toISOString().slice(0, 10);
}

/** The span's title, which is the whole tip when no script runs. */
export function claimTitle(c: Claim): string {
  const check = c.check;
  switch (check.kind) {
    case "test":
      return "Verified by a contract test on every release";
    case "measured":
      return `Verified ${check.on}: ${check.how}`;
    default: {
      const _exhaustive: never = check;
      return _exhaustive;
    }
  }
}

const attr = (s: string) => s.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");

/** The markup a page puts around a claim word. Pages are held to it byte for byte. */
export function claimSpan(id: string, word: string): string {
  const c = CLAIMS.get(id);
  if (!c) throw new Error(`claimSpan: ${id} is not in src/worker/claims.json`);
  return `<span class="claim" data-claim="${id}" title="${attr(claimTitle(c))}">${word}</span>`;
}

/** /claims.json. `uploaded` is the serving version's upload time, null off Cloudflare. */
export function claimsDocument(uploaded: string | null) {
  const release = uploaded ? uploaded.slice(0, 10) : null;
  const claims: Record<string, { says: string; kind: Check["kind"]; verified: string | null; how: string; expires: string | null }> = {};
  for (const c of REGISTRY.claims) {
    const check = c.check;
    if (check.kind === "test") claims[c.id] = { says: c.says, kind: "test", verified: release, how: "a contract test, on every release", expires: null };
    else claims[c.id] = { says: c.says, kind: "measured", verified: check.on, how: check.how, expires: expiresOn(check.on) };
  }
  return { release, maxAgeDays: MEASURED_MAX_AGE_DAYS, claims };
}

export function handleClaimsJson(_request: Request, env: Pick<Env, "CF_VERSION_METADATA">): Response {
  // Five minutes: the body changes only when a version uploads.
  return jsonResponse(claimsDocument(env.CF_VERSION_METADATA?.timestamp ?? null), 200, { "cache-control": "public, max-age=300" }, { pretty: false });
}
