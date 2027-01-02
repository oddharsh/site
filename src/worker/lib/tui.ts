// tui.ts: the frame layout behind the terminal tools (/finger, /dict, ...). Rules, columns, and
// the width math that keeps an 80-column frame actually 80 columns wide.
//
// The whole module is pure: strings in, strings out. No env, no fetch, no state.
// That is what lets the same renderer answer an HTTP GET, an MCP tools/call, and
// a contract test without three code paths.
//
// A LINE is a string and a BLOCK is an array of lines. rule/kv/meter/keys return
// a line; wrap/table return a block, so a caller spreads those.
//
// Frames carry no colour and draw no border. The audience for a .txt route is
// curl and a model, and an escape sequence in a model's context window is noise
// the model then has to be robust to.
//
// Width is counted in GRAPHEME CLUSTERS, so an emoji, an accented stem or a
// combining mark counts as one column. It is still wrong for CJK (double-width),
// which is absent from the data these frames render (photo stems, film
// simulations, URLs, English prose), and the cost of being wrong is a column out
// of line rather than anything structural. Said plainly here so the next
// person doesn't discover it as a bug.

import { asScalarText } from "./parse.ts";

export const COLS = 80;

// The eight block glyphs a sparkline steps through, lowest first. /radar and
// /census each scale a series onto them their own way.
export const SPARK = "▁▂▃▄▅▆▇█";

// Every character in these ranges is a whole grapheme that never joins its
// neighbour, so for a string made only of them a UTF-16 unit is a column, and
// the common case never builds a segmenter.
const NEVER_COMBINES = /^[ -\u02ff\u2013\u2014\u2018-\u201f\u2022\u2026\u2190-\u2bff]*$/;
let segmenter: Intl.Segmenter | undefined;
const graphemes = (text: string) => Array.from((segmenter ??= new Intl.Segmenter()).segment(text), (g) => g.segment);

/** Visible width of a line, in grapheme clusters. */
export const width = (text: string) => (NEVER_COMBINES.test(text) ? text.length : graphemes(text).length);

/** The columns of a line from `from` up to `to`. */
const columns = (text: string, from: number, to: number) => (NEVER_COMBINES.test(text) ? text.slice(from, to) : graphemes(text).slice(from, to).join(""));

/** Truncate a line to `w` columns, marking the cut with a single-column ellipsis. */
export function truncTo(text: string, w: number) {
  if (w <= 0) return "";
  return width(text) <= w ? text : columns(text, 0, w - 1) + "…";
}

/** Truncate then pad: a line that is EXACTLY `w` columns, whatever went in. */
export const fit = (text: string, w: number) => truncTo(text, w) + " ".repeat(Math.max(0, w - width(text)));

/** Right-align a line within `w` columns. */
export const rightTo = (text: string, w: number) => " ".repeat(Math.max(0, w - width(text))) + truncTo(text, w);

/** Wrap plain text to `w` columns on word boundaries. */
export function wrap(text: string, w: number): string[] {
  // Decided once for the whole text: asking per word costs a warm /dict 12% more
  // instructions (2.04 million against 1.82 million in workerd, 2026-12-26).
  const measure = NEVER_COMBINES.test(text) ? (part: string) => part.length : width;
  const out: string[] = [];
  let cur = "";
  for (const word of text.split(/\s+/).filter(Boolean)) {
    if (cur && measure(cur) + 1 + measure(word) > w) {
      out.push(cur);
      cur = "";
    }
    cur += cur ? " " + word : word;
  }
  if (cur) out.push(cur);
  // A single word longer than the column (a URL, usually) still has to fit.
  return out.flatMap((row) => (measure(row) <= w ? row : Array.from({ length: Math.ceil(measure(row) / w) }, (_, i) => columns(row, i * w, (i + 1) * w))));
}

/** A horizontal rule, optionally captioned. */
export function rule(w: number, label = "") {
  const lead = label ? `── ${label} ` : "";
  return lead + "─".repeat(Math.max(0, w - width(lead)));
}

/** `label ....... value`, the field row every frame is mostly made of. */
export const kv = (label: string, value: unknown, w: number, gutter = 18) =>
  fit(label, Math.min(gutter, w)) + truncTo(asScalarText(value ?? "—"), Math.max(0, w - gutter));

/**
 * A meter: `Classic Chrome  ▇▇▇▇▇▇▁▁▁▁  42`. Used for facet counts, where the
 * shape of the distribution is the answer and the exact number is a footnote.
 */
export function meter(label: string, value: number, max: number, w: number, labelW: number) {
  const numW = String(max).length;
  // labelW + barW + one space + numW must total exactly w, or the bars in a stack
  // end at a ragged right edge and stop reading as a shared axis.
  const barW = Math.max(4, w - labelW - numW - 1);
  const filled = max > 0 ? Math.round((value / max) * barW) : 0;
  return `${fit(label, labelW)}${"▇".repeat(filled)}${"▁".repeat(Math.max(0, barW - filled))} ${rightTo(String(value), numW)}`;
}

type Column = { title: string; width?: number; align?: "right" };

/** A column table under a header row. A column with no width shares the remaining space. */
export function table({ cols, rows, width: w = COLS }: { cols: Column[]; rows: string[][]; width?: number }): string[] {
  const fixed = cols.reduce((n, c) => n + (c.width || 0), 0);
  const flexCount = cols.filter((c) => !c.width).length;
  const flexW = flexCount ? Math.max(6, Math.floor((w - fixed - (cols.length - 1)) / flexCount)) : 0;
  const widths = cols.map((c) => c.width || flexW);
  const lay = (cells: string[]) => cells.map((cell, i) => (cols[i].align === "right" ? rightTo : fit)(cell, widths[i])).join(" ");
  return [lay(cols.map((c) => c.title)), widths.map((n) => "─".repeat(n)).join(" "), ...rows.map(lay)];
}

/** The status bar's `KEY label` pairs, laid out as one line. */
export const keys = (pairs: string[][]) => pairs.map(([key, label]) => `${key} ${label}`).join("  ");

/** What a tool draws. The status prints under the body; "" is a frame with none. */
export type Frame = { title: string; body: string[]; status: string | string[] };

/**
 * A frame as the text curl, MCP, and the contract tests all read: a title, a
 * blank line, and indented content. Trailing whitespace goes, since it carries
 * no information and is what makes a diff of two frames noisy. A control character
 * is replaced one for one, so the columns hold: a frame prints other people's
 * titles, where a terminal obeys an escape sequence and a line break forges a row.
 */
export function frameText({ title, body, status }: Frame) {
  const lines = [title, "", ...[...body, "", ...[status].flat()].map((line) => "  " + line)];
  const plain = (line: string) => line.replace(/[\t\n\r]/g, " ").replace(/\p{Cc}/gu, "\ufffd");
  return lines.map((line) => plain(line).replace(/ +$/, "")).join("\n");
}
