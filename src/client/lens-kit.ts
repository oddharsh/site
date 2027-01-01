// lens-kit.js — the formatting helpers the six /lens feature islands share.
//
// Each island imports this module relatively ("./lens-kit.js"), so the browser,
// bun test and the type checker all resolve the same file. The build rewrites
// that specifier to the hashed name; client-assets.ts declares the spelling.
//
// The shell (lens.js) keeps its own section and kvTable, and the difference is
// deliberate: its section runs captions through the glossary, and its kvTable
// shows an empty header value, because a header sent empty is data. lens-panels
// and the other view modules reach those through LensUiKit. These are the
// islands' versions: plain captions, and empty values skipped.

// What the helpers print. An object would print as [object Object], so it is
// not one of them.
type Printable = string | number | boolean | null | undefined;

export interface LensUiKit {
  esc: (s: unknown) => string;
  bytes: (n: number | null | undefined) => string;
  fmtTok: (n: number) => string;
  fmtUsd: (x: number) => string;
  has: (o: unknown) => boolean;
  httpText: (s: number) => string;
  section: (title: string, badge: { text: string; kind?: string } | null, caption: string, inner: string) => string;
  kvTable: (obj: Record<string, any>, order?: string[]) => string;
  tags: (arr: string[] | null | undefined) => string;
  pre: (text: string, light?: boolean) => string;
  badge: (text: string, kind?: string, title?: string) => string;
  briefTable: (rows: Array<[string, string, string, string]>) => string;
  glossify: (escaped: string, only?: string[]) => string;
  term: (key: string, text: string) => string;
}

/* oxlint-disable no-restricted-syntax -- a hand-rolled parser is made
     of typeof; keeping the checks here rather than at each use is the point. */
export function asText(v: unknown): string | null {
  return typeof v === "string" && v !== "" ? v : null;
}
export function asNumber(v: unknown): number | null {
  return typeof v === "number" && isFinite(v) ? v : null;
}
export function asRecord(v: unknown): Record<string, any> | null {
  return v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, any>) : null;
}
/* oxlint-enable no-restricted-syntax */

export function esc(s: Printable): string {
  return String(s == null ? "" : s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}
export function bytes(n: number | null | undefined): string {
  if (n == null) return "?";
  if (n < 1024) return n + " B";
  if (n < 1024 * 1024) return (n / 1024).toFixed(1) + " KB";
  return (n / 1048576).toFixed(2) + " MB";
}
export function num(n: Printable): string {
  return String(n == null ? "?" : n).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}
export function trim(value: Printable, max: number): string {
  var text = String(value == null ? "" : value)
    .replace(/\s+/g, " ")
    .replace(/^\s+|\s+$/g, "");
  return text.length > max ? text.slice(0, max) + "…" : text;
}
export function section(title: string, badge: { text: string; kind?: string } | null, caption: string, inner?: string): string {
  return (
    '<div class="lx-sec"><div class="lx-sec-h">' +
    esc(title) +
    (badge ? ' <span class="lx-badge' + (badge.kind ? " " + badge.kind : "") + '">' + esc(badge.text) + "</span>" : "") +
    "</div>" +
    (caption ? '<div class="lx-cap">' + esc(caption) + "</div>" : "") +
    (inner || "") +
    "</div>"
  );
}
export function kvTable(obj: Record<string, Printable>): string {
  var keys = Object.keys(obj).filter((key) => {
    return obj[key] != null && obj[key] !== "";
  });
  if (!keys.length) return '<div class="lx-none">none</div>';
  return (
    '<table class="lx-kv">' +
    keys
      .map((key) => {
        return "<tr><td>" + esc(key) + "</td><td>" + esc(obj[key]) + "</td></tr>";
      })
      .join("") +
    "</table>"
  );
}
export function pre(text: Printable, light?: boolean): string {
  return '<pre class="lx-pre' + (light ? " lx-pre-light" : "") + '">' + esc(text) + "</pre>";
}

// An element, its class and what goes inside it. A string goes in as a text
// node, so markup in a stranger's string shows and never runs.
export function mk<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string | null,
  ...inside: (Node | string | null | undefined)[]
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  node.append(...inside.filter((one) => one != null));
  return node;
}

// What one of Lens's own routes answered, or { ok: false, error }. The body is
// read as text and parsed by hand: these routes answer JSON on every path they
// control, so a body that isn't JSON means something ANSWERED FOR THEM, a
// Cloudflare 1101/1102/524 page, which is HTML. Calling .json() on that surfaces
// V8's "Unexpected token '<', \"<!DOCTYPE \"..." to the reader, which names the
// parser rather than the failure.
export async function lensJson(url: string, who: string, what: string) {
  let status: number, headers: Headers, text: string;
  try {
    const response = await fetch(url);
    ({ status, headers } = response);
    text = await response.text();
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
  try {
    const json = JSON.parse(text);
    if (json) return json;
  } catch (_e) {
    // The error below says what came instead.
  }
  const type = headers.get("content-type") || "an unknown body";
  return {
    ok: false,
    error: `${who} answered with ${type} instead of ${what} (HTTP ${status}). That is the edge or the Worker failing, not the target page.`,
  };
}
