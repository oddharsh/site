// prose-dashes.ts: find the em dashes a reader sees in a document's prose.
//
// The house voice bans the em dash in page copy (gotcha 32). pages:check
// enforced that for Garage titles and quiz payloads only until 2026-11-28, when
// a Safari walk of all 80 pages found them in /ledger, /inbox, /writing,
// /serendipity, /lens/census, /reading and six tool pages.
//
// "Prose" is the text a reader sees, plus the attributes a browser or a crawler
// shows as text: title, alt, aria-label and <meta content>. Code is not
// prose, so <pre> and <code> bodies are skipped with <script> and <style>; the
// /lwe demos quote real program output there.
//
// A dash standing in for a missing value is not prose either: the lone "—" a
// demo cell shows until its script fills it (/lwe/fhe, /lwe/mpc,
// /lwe/vigenere, the /lens/census table), and "(—, AS—)" on /whoareyou when a
// lookup has no answer. Those dashes touch a bracket, comma, colon, slash or
// the edge of their element. A prose dash sits between two pieces of text, so
// that is the test: the nearest visible character on each side must be
// something other than an edge or one of those delimiters.

import { stripUnrendered } from "./html-raw-text.ts";

const DASH = /—|&mdash;|&#8212;|&#x2014;/gi;
// The edge of an element's text. A control character, so no page holds one.
const EDGE = "\u0001";
// What may stand beside a value placeholder. Quotes and periods are left out
// on purpose: `"so" — then` and `end. — Next` are prose.
const VALUE_EDGE = new Set(["", EDGE, "(", ")", "[", "]", ",", ":", "/"]);
// Tags that run inside a line of prose, so text on either side of one reads
// as one sentence. Every other tag is an edge: a table cell's placeholder must
// not read as prose because its neighbours hold words.
const INLINE = /^<\/?(a|abbr|b|bdi|cite|data|dfn|em|i|kbd|mark|q|s|samp|small|span|strong|sub|sup|time|u|var)\b/i;

/** One prose em dash, with the text around it so a failure can be found. */
export interface ProseDash {
  where: string;
  context: string;
}

const visible = (s: string) => s.replace(/&nbsp;|&#160;| /g, " ");

/** The em dashes in `text` that sit between two pieces of prose. */
export function dashesInText(raw: string, where: string): ProseDash[] {
  const text = visible(raw);
  const out: ProseDash[] = [];
  for (const m of text.matchAll(DASH)) {
    const left = text.slice(0, m.index).trimEnd().at(-1) ?? "";
    const right = text.slice(m.index + m[0].length).trimStart()[0] ?? "";
    if (VALUE_EDGE.has(left) || VALUE_EDGE.has(right)) continue;
    const context = text
      .slice(Math.max(0, m.index - 40), m.index + m[0].length + 40)
      .replaceAll(EDGE, " ")
      .replace(/\s+/g, " ")
      .trim();
    out.push({ where, context });
  }
  return out;
}

const SHOWN_ATTRIBUTES = /\s(title|alt|aria-label|content)\s*=\s*(?:"([^"]*)"|'([^']*)')/gi;

/** The prose em dashes in an HTML document: its text and its shown attributes. */
export function proseDashes(html: string): ProseDash[] {
  const shown = stripUnrendered(html, ["script", "style", "pre", "code"]);
  const out: ProseDash[] = [];
  for (const tag of shown.matchAll(/<[^>]*>/g)) {
    for (const a of tag[0].matchAll(SHOWN_ATTRIBUTES)) {
      const name = a[1].toLowerCase();
      if (name === "content" && !/^<meta\b/i.test(tag[0])) continue;
      out.push(...dashesInText(a[2] ?? a[3], `${name}=""`));
    }
  }
  // A text node that is nothing but a dash is a placeholder, whatever its
  // neighbours say: /lwe/mpc's `<b>BGW</b><span class="v">—</span>` would
  // otherwise read "BGW — needs" once the inline tags join.
  const text = shown.replace(new RegExp(`>\\s*(?:${DASH.source})\\s*<`, "gi"), "><").replace(/<[^>]*>/g, (tag) => (INLINE.test(tag) ? " " : EDGE));
  out.push(...dashesInText(text, "text"));
  return out;
}
