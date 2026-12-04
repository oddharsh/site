// Where an inert region of HTML ends, read the way the HTML tokenizer reads it.
//
// webmention.ts strips comments, <script>, <style>, <template>, <textarea>,
// <svg> and <noscript> before it looks for a link to the target, because an
// anchor inside any of them never renders. The page is whatever a stranger
// sent, so the one rule that matters is direction: ending a region LATER than a
// browser does strips a real link and refuses a real mention, while ending it
// EARLIER exposes an anchor no browser renders and credits a forged one. Where
// this scan can't match the tokenizer exactly, it ends later.
//
// Each rule below closed a forgery the Codex review on #2005 found (2026-12-01),
// after a regex took the first `>` after `</name` as the end:
//   - a tag ends at the first `>` outside a quoted attribute value, and a quote
//     opens a value only right after `=` (`</script data='>…'>`, `</script x">`)
//   - a name ends at HTML whitespace (tab, LF, FF, CR, space), a solidus or the
//     bracket; NBSP and the rest of JavaScript's \s don't end it
//   - <template> and <svg> hold markup, so a close inside a comment, a bogus
//     comment, an attribute value, a CDATA section or a nested raw-text element
//     doesn't end them, and a nested element of the same name nests
//   - <script> keeps the tokenizer's escape states, so `<!--<script></script>`
//     inside a script doesn't end it
// Every loop only moves forward, so a page is read in linear time.

const RAW_TEXT = new Set(["style", "textarea", "noscript", "title", "xmp", "iframe", "noembed", "noframes"]);
const isSpace = (c: string | undefined) => c === " " || c === "\t" || c === "\n" || c === "\f" || c === "\r";
const endsName = (c: string | undefined) => isSpace(c) || c === "/" || c === ">";
const isLetter = (c: string | undefined) => c !== undefined && /[a-zA-Z]/.test(c);

const namedAt = (s: string, i: number, name: string) => s.slice(i, i + name.length).toLowerCase() === name && endsName(s[i + name.length]);
const startTagAt = (s: string, i: number, name: string) => s[i] === "<" && namedAt(s, i + 1, name);
const endTagAt = (s: string, i: number, name: string) => s[i] === "<" && s[i + 1] === "/" && namedAt(s, i + 2, name);

function nameAt(s: string, i: number) {
  let j = i;
  while (j < s.length && !endsName(s[j])) j++;
  return s.slice(i, j);
}

type TagEnd = { end: number; selfClosing: boolean } | null;

// Where a tag ends, from just past its name: the tokenizer's attribute states.
function tagEnd(s: string, from: number): TagEnd {
  let state: "before" | "name" | "afterName" | "beforeValue" | "double" | "single" | "unquoted" | "afterQuoted" = "before";
  for (let i = from; i < s.length; i++) {
    const c = s[i];
    if (state === "double" || state === "single") {
      if (c === (state === "double" ? '"' : "'")) state = "afterQuoted";
    } else if (state === "unquoted") {
      if (isSpace(c)) state = "before";
      else if (c === ">") return { end: i + 1, selfClosing: false };
    } else if (state === "beforeValue") {
      if (c === '"') state = "double";
      else if (c === "'") state = "single";
      else if (c === ">") return { end: i + 1, selfClosing: false };
      else if (!isSpace(c)) state = "unquoted";
    } else if (c === ">") {
      return { end: i + 1, selfClosing: false };
    } else if (c === "/") {
      if (s[i + 1] === ">") return { end: i + 2, selfClosing: true };
      state = "before";
    } else if (isSpace(c)) {
      if (state === "name" || state === "afterQuoted") state = "afterName";
    } else if (c === "=" && (state === "name" || state === "afterName")) {
      state = "beforeValue";
    } else {
      state = "name";
    }
  }
  return null;
}

// <style>, <textarea> and the other raw-text elements end at the first end tag
// of their own name, whatever comes before it.
function rawTextEnd(s: string, from: number, name: string) {
  for (let i = s.indexOf("</", from); i !== -1; i = s.indexOf("</", i + 1)) {
    if (endTagAt(s, i, name)) return tagEnd(s, i + 2 + name.length)?.end ?? -1;
  }
  return -1;
}

// <script>, with the escaped and double-escaped states `<!--` and a nested
// `<script` move it through.
function scriptEnd(s: string, from: number) {
  let state: "data" | "escaped" | "double" = "data";
  for (let i = from; i < s.length;) {
    if (state === "data") {
      const lt = s.indexOf("<", i);
      if (lt === -1) return -1;
      if (s.startsWith("<!--", lt)) {
        state = "escaped";
        i = lt + 2; // at the dashes, so `<!-->` ends the escape at once
      } else if (endTagAt(s, lt, "script")) {
        return tagEnd(s, lt + 8)?.end ?? -1;
      } else {
        i = lt + 1;
      }
    } else if (s.startsWith("-->", i)) {
      state = "data";
      i += 3;
    } else if (state === "escaped" && endTagAt(s, i, "script")) {
      return tagEnd(s, i + 8)?.end ?? -1;
    } else if (state === "escaped" && startTagAt(s, i, "script")) {
      state = "double";
      i += 7;
    } else if (state === "double" && endTagAt(s, i, "script")) {
      state = "escaped";
      i += 8;
    } else {
      i++;
    }
  }
  return -1;
}

// <template> and <svg> hold markup: skip comments, bogus comments, CDATA (svg),
// every other tag whole, and raw-text elements (template), and count nesting.
function markupEnd(s: string, from: number, name: string) {
  let depth = 0;
  for (let i = from; i < s.length;) {
    const lt = s.indexOf("<", i);
    if (lt === -1) return -1;
    const next = s[lt + 1];
    if (s.startsWith("<!--", lt)) {
      const close = s.indexOf("-->", lt + 4);
      if (close === -1) return -1;
      i = close + 3;
    } else if (name === "svg" && s.startsWith("<![CDATA[", lt)) {
      const close = s.indexOf("]]>", lt + 9);
      if (close === -1) return -1;
      i = close + 3;
    } else if (next === "!" || next === "?" || (next === "/" && !isLetter(s[lt + 2]))) {
      const close = s.indexOf(">", lt + 2);
      if (close === -1) return -1;
      i = close + 1;
    } else if (next === "/") {
      const tag = nameAt(s, lt + 2);
      const t = tagEnd(s, lt + 2 + tag.length);
      if (!t) return -1;
      if (tag.toLowerCase() === name) {
        if (depth === 0) return t.end;
        depth--;
      }
      i = t.end;
    } else if (isLetter(next)) {
      const tag = nameAt(s, lt + 1).toLowerCase();
      const t = tagEnd(s, lt + 1 + tag.length);
      if (!t) return -1;
      i = t.end;
      if (tag === name && !(name === "svg" && t.selfClosing)) depth++;
      else if (name === "template" && tag === "plaintext") return -1;
      else if (name === "template" && (tag === "script" || RAW_TEXT.has(tag))) {
        i = tag === "script" ? scriptEnd(s, t.end) : rawTextEnd(s, t.end, tag);
        if (i === -1) return -1;
      }
    } else {
      i = lt + 1;
    }
  }
  return -1;
}

/** Where the element whose `<name` ends at `from` closes, or -1 when nothing in
 *  the page closes it. `name` is lowercase. */
export function inertElementEnd(s: string, from: number, name: string) {
  const open = tagEnd(s, from);
  if (!open) return -1;
  if (name === "svg" && open.selfClosing) return open.end; // foreign content honours `<svg/>`
  if (name === "script") return scriptEnd(s, open.end);
  if (name === "plaintext") return -1; // no end tag ends it; the document does
  if (name === "template" || name === "svg") return markupEnd(s, open.end, name);
  return rawTextEnd(s, open.end, name);
}
