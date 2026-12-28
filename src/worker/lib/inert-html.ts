// Where an inert region of HTML ends, read the way the HTML tokenizer reads it.
//
// webmention.ts strips comments, <script>, the raw-text elements, <template>,
// <svg> and <math> before it looks for a link to the target, because an HTML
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
//   - <template>, <svg> and <math> hold markup, so a close inside a comment, a
//     bogus comment, an attribute value, a CDATA section or a nested raw-text
//     element doesn't end them, and a nested element of the same name nests
//     (markupEnd has the foreign-content rules a 2026-12-03 review added)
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

type Attribute = { name: string; value: string };
type TagEnd = { end: number; selfClosing: boolean; attrs: Attribute[] } | null;

// Where a tag ends, from just past its name: the tokenizer's attribute states.
// The attributes come back too, because two of them change how foreign content
// parses (<font color> breaks out of <svg>, and <annotation-xml encoding>
// decides whether its children are HTML).
function tagEnd(s: string, from: number): TagEnd {
  let state: "before" | "name" | "afterName" | "beforeValue" | "double" | "single" | "unquoted" | "afterQuoted" = "before";
  const attrs: Attribute[] = [];
  const value = (c: string) => {
    const last = attrs.at(-1);
    if (last) last.value += c;
  };
  for (let i = from; i < s.length; i++) {
    const c = s[i];
    if (state === "double" || state === "single") {
      if (c === (state === "double" ? '"' : "'")) state = "afterQuoted";
      else value(c);
    } else if (state === "unquoted") {
      if (isSpace(c)) state = "before";
      else if (c === ">") return { end: i + 1, selfClosing: false, attrs };
      else value(c);
    } else if (state === "beforeValue") {
      if (c === '"') state = "double";
      else if (c === "'") state = "single";
      else if (c === ">") return { end: i + 1, selfClosing: false, attrs };
      else if (!isSpace(c)) {
        state = "unquoted";
        value(c);
      }
    } else if (c === ">") {
      return { end: i + 1, selfClosing: false, attrs };
    } else if (c === "/") {
      if (s[i + 1] === ">") return { end: i + 2, selfClosing: true, attrs };
      state = "before";
    } else if (isSpace(c)) {
      if (state === "name" || state === "afterQuoted") state = "afterName";
    } else if (c === "=" && (state === "name" || state === "afterName")) {
      state = "beforeValue";
    } else {
      const last = attrs.at(-1);
      if (state === "name" && last) last.name += c.toLowerCase();
      else attrs.push({ name: c.toLowerCase(), value: "" });
      state = "name";
    }
  }
  return null;
}

// A comment from its `<!--`: `<!-->` and `<!--->` end at once (the tokenizer's
// abrupt-closing-of-empty-comment), and otherwise `-->` or `--!>` ends it.
export function commentEnd(s: string, lt: number) {
  if (s[lt + 4] === ">") return lt + 5;
  if (s.startsWith("->", lt + 4)) return lt + 6;
  const close = /--!?>/g;
  close.lastIndex = lt + 4;
  const m = close.exec(s);
  return m ? m.index + m[0].length : -1;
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

// <template>, <svg> and <math> hold markup, and where one ends depends on the
// elements open inside it, so this keeps the tree builder's stack for just that
// region. Three rules follow from the stack and nowhere else:
//   - The tokenizer reads by the CURRENT element's namespace. HTML rules make
//     <style>, <script> and the rest raw text; in svg or math they're ordinary
//     elements, and <![CDATA[ opens a CDATA section where it would otherwise
//     be a bogus comment.
//   - Integration points (svg foreignObject, desc and title; math mi, mo, mn,
//     ms, mtext; annotation-xml with an HTML encoding) parse their children as
//     HTML again, so a raw-text element inside one hides a </svg>.
//   - In svg or math, a start tag from BREAKOUT (or <font> with color, face or
//     size) and the end tags </br> and </p> pop back to the nearest HTML
//     element. With nothing HTML inside the region, that ends it, before the
//     tag, which a browser renders as ordinary HTML.
// Found by a blind review against parse5 8.0.1 on 2026-12-03; the literal
// cases in contract-webmention-foreign-content name each input.
//
// HTML elements inside the region use one approximation of the in-body end
// tag rules: an end tag closes the nearest open HTML element of its name,
// unless a special element sits between. Implied end tags, the adoption agency
// and table modes aren't modelled; none of them pops an element below an
// integration point, which is what decides where an svg or math region ends.
const BREAKOUT = new Set(
  "b big blockquote body br center code dd div dl dt em embed h1 h2 h3 h4 h5 h6 head hr i img li listing menu meta nobr ol p pre ruby s small span strong strike sub sup table tt u ul var".split(
    " ",
  ),
);
const VOID = new Set("area base basefont bgsound br col embed frame hr image img input keygen link meta param source track wbr".split(" "));
// Start tags the in-body rules drop, so they never open anything.
const DROPPED = new Set(["html", "head", "body", "frameset"]);
// An end tag that matches nothing open in an svg or math region goes to the
// HTML rules for the elements opened BEFORE the region: </div> in
// <div><svg></div> closes the svg. The scan reads the page before the region
// for start tags of that name, and when one might still be open it reads the
// region as running to the end of the page. Raw-text elements and <template>
// can't be open there, since nothing opens inside raw text and the caller
// skips a template whole.
//
// One reader serves the whole page and its regions come in page order, so the
// scan carries on from the region before: starting over at each one took 1.1 s
// on 64 KB of "<svg></q></svg>" in Node 26 (2026-12-26). A name can hold a "<",
// so in <a<svg> the region cuts the name <a<svg to <a, for that region alone.
export function openersBefore(s: string) {
  const names = new Set<string>();
  const scan = /<([a-zA-Z][^\t\n\f\r />]*)/g;
  let next: RegExpExecArray | null | undefined;
  return (regionStart: number) => {
    let cut: string | undefined;
    return (tag: string) => {
      if (tag === "script" || tag === "template" || tag === "plaintext" || RAW_TEXT.has(tag)) return false;
      if (cut === undefined) {
        if (next === undefined) next = scan.exec(s);
        for (; next && next.index + next[0].length <= regionStart; next = scan.exec(s)) names.add(next[1].toLowerCase());
        cut = next && next.index < regionStart ? s.slice(next.index + 1, regionStart).toLowerCase() : "";
      }
      return names.has(tag) || tag === cut;
    };
  };
}

// The in-body rules' special category, whose elements stop an end tag's walk.
const SPECIAL = new Set(
  "address applet area article aside base basefont bgsound blockquote body br button caption center col colgroup dd details dir div dl dt embed fieldset figcaption figure footer form frame frameset h1 h2 h3 h4 h5 h6 head header hgroup hr html iframe img input keygen li link listing main marquee menu meta nav noembed noframes noscript object ol p param plaintext pre script search section select source style summary table tbody td template textarea tfoot th thead title tr track ul wbr xmp".split(
    " ",
  ),
);

type Open = { name: string; ns: "html" | "svg" | "math"; integration: "none" | "html" | "text" };

function opened(name: string, ns: Open["ns"], attrs: Attribute[]): Open {
  if (ns === "svg" && (name === "foreignobject" || name === "desc" || name === "title")) return { name, ns, integration: "html" };
  if (ns === "math" && ["mi", "mo", "mn", "ms", "mtext"].includes(name)) return { name, ns, integration: "text" };
  if (ns === "math" && name === "annotation-xml") {
    const encoding = attrs.find((a) => a.name === "encoding")?.value.toLowerCase();
    if (encoding === "text/html" || encoding === "application/xhtml+xml") return { name, ns, integration: "html" };
  }
  return { name, ns, integration: "none" };
}

// Does a start tag go through the HTML rules, given the current element? The
// spec's tree construction dispatcher, less the cases for character tokens.
function startsAsHtml(top: Open, tag: string) {
  if (top.ns === "html" || top.integration === "html") return true;
  if (top.integration === "text") return tag !== "mglyph" && tag !== "malignmark";
  return top.ns === "math" && top.name === "annotation-xml" && tag === "svg";
}

const breaksOut = (tag: string, attrs: Attribute[]) =>
  BREAKOUT.has(tag) || (tag === "font" && attrs.some((a) => a.name === "color" || a.name === "face" || a.name === "size"));

const stopsEndTag = (node: Open) => (node.ns === "html" ? SPECIAL.has(node.name) : node.integration !== "none" || node.name === "annotation-xml");

// The stack of open elements. Each entry holds the position of the nearest HTML
// element and the nearest one that stops an end tag's walk, itself included, and
// `last` holds each name's nearest position, so an end tag finds its element
// without walking: <svg>, 32 KB of <g> and 32 KB of </x> took 398 ms in Node 26
// (2026-12-26) when it walked. No name holds a "/", so the "/" keys are the svg
// and math names.
class OpenElements {
  #entries: (Open & { key: string; shadowed: number; html: number; stop: number })[] = [];
  #last = new Map<string, number>();
  get length() {
    return this.#entries.length;
  }
  top() {
    return this.#entries.at(-1);
  }
  push(node: Open) {
    const at = this.#entries.length;
    const below = this.top();
    const key = node.ns === "html" ? node.name : `/${node.name}`;
    this.#entries.push({
      ...node,
      key,
      shadowed: this.#last.get(key) ?? -1,
      html: node.ns === "html" ? at : (below?.html ?? -1),
      stop: stopsEndTag(node) ? at : (below?.stop ?? -1),
    });
    this.#last.set(key, at);
  }
  truncate(length: number) {
    while (this.#entries.length > length) {
      const node = this.#entries.pop();
      if (node) this.#last.set(node.key, node.shadowed);
    }
  }
  lastHtml(name: string) {
    return this.#last.get(name) ?? -1;
  }
  lastForeign(name: string) {
    return this.#last.get(`/${name}`) ?? -1;
  }
}

// Pop to the nearest HTML element or integration point, the way foreign
// content hands a breakout tag back to the HTML rules.
function popForeign(stack: OpenElements) {
  for (let top = stack.top(); top && top.ns !== "html" && top.integration === "none"; top = stack.top()) stack.truncate(stack.length - 1);
}

// The in-body end tag rules, approximated (see above). True when `tag` closed
// the region's own root.
function htmlEndTag(stack: OpenElements, tag: string) {
  const k = stack.lastHtml(tag);
  if (k === -1 || k < (stack.top()?.stop ?? -1)) return false;
  stack.truncate(k);
  return k === 0;
}

function markupEnd(s: string, from: number, root: Open, outer: (tag: string) => boolean) {
  const stack = new OpenElements();
  stack.push(root);
  // Each `<` is read at most twice (once more after a breakout pops to HTML),
  // so a page of n characters takes fewer than 2n + 2 steps. Past that the
  // loop has stopped advancing, which on a stranger's page would spin the
  // Worker until its CPU limit.
  const steps = 2 * s.length + 2;
  for (let i = from, step = 0; i < s.length; step++) {
    if (step > steps) throw new Error(`inert-html: no progress at ${i} after ${step} steps`);
    const top = stack.top();
    // Every path that empties the stack returns, so the root is still open here.
    if (!top) throw new Error("inert-html: region stack emptied without returning");
    const lt = s.indexOf("<", i);
    if (lt === -1) return -1;
    const next = s[lt + 1];
    if (s.startsWith("<!--", lt)) {
      i = commentEnd(s, lt);
      if (i === -1) return -1;
    } else if (top.ns !== "html" && s.startsWith("<![CDATA[", lt)) {
      const close = s.indexOf("]]>", lt + 9);
      if (close === -1) return -1;
      i = close + 3;
    } else if (next === "!" || next === "?" || (next === "/" && !isLetter(s[lt + 2]))) {
      const close = s.indexOf(">", lt + 2);
      if (close === -1) return -1;
      i = close + 1;
    } else if (next === "/") {
      const tag = nameAt(s, lt + 2).toLowerCase();
      const t = tagEnd(s, lt + 2 + tag.length);
      if (!t) return -1;
      i = t.end;
      if (top.ns === "html") {
        if (htmlEndTag(stack, tag)) return t.end;
      } else if (tag === "br" || tag === "p") {
        // Pop to HTML content, then the HTML rules take the tag. Not a second
        // pass through this loop: with an integration point on top, that pass
        // would land back here and never advance.
        popForeign(stack);
        if (stack.length === 0) return lt;
        if (htmlEndTag(stack, tag)) return t.end;
      } else {
        // Foreign content's "any other end tag": close the nearest element of
        // that name, unless an HTML element comes first, which hands the tag to
        // the HTML rules.
        const k = stack.lastForeign(tag);
        if (top.html > k) {
          if (htmlEndTag(stack, tag)) return t.end;
        } else if (k !== -1) {
          stack.truncate(k);
          if (k === 0) return t.end;
        } else if (outer(tag)) return -1;
      }
    } else if (isLetter(next)) {
      const tag = nameAt(s, lt + 1).toLowerCase();
      const t = tagEnd(s, lt + 1 + tag.length);
      if (!t) return -1;
      i = t.end;
      if (!startsAsHtml(top, tag)) {
        if (breaksOut(tag, t.attrs)) {
          popForeign(stack);
          if (stack.length === 0) return lt;
          i = lt; // reprocess under the HTML rules
        } else if (!t.selfClosing) {
          stack.push(opened(tag, top.ns, t.attrs));
        }
      } else if (tag === "svg" || tag === "math") {
        if (!t.selfClosing) stack.push(opened(tag, tag, t.attrs));
      } else if (tag === "plaintext") {
        return -1;
      } else if (tag === "script" || RAW_TEXT.has(tag)) {
        i = tag === "script" ? scriptEnd(s, t.end) : rawTextEnd(s, t.end, tag);
        if (i === -1) return -1;
      } else if (!VOID.has(tag) && !DROPPED.has(tag)) {
        stack.push({ name: tag, ns: "html", integration: "none" });
      }
    } else {
      i = lt + 1;
    }
  }
  return -1;
}

/** Where the element whose `<name` ends at `from` closes, or -1 when nothing in
 *  the page closes it. An svg or math region can also end before a tag that
 *  breaks out of it, at that tag's `<`. `name` is lowercase, and `openers` is
 *  the page's openersBefore(s), shared by its regions in page order. */
export function inertElementEnd(s: string, from: number, name: string, openers: ReturnType<typeof openersBefore>) {
  const open = tagEnd(s, from);
  if (!open) return -1;
  if ((name === "svg" || name === "math") && open.selfClosing) return open.end; // foreign content honours `<svg/>`
  if (name === "script") return scriptEnd(s, open.end);
  if (name === "plaintext") return -1; // no end tag ends it; the document does
  const outer = openers(from - name.length - 1);
  if (name === "template") return markupEnd(s, open.end, { name, ns: "html", integration: "none" }, outer);
  if (name === "svg" || name === "math") return markupEnd(s, open.end, { name, ns: name, integration: "none" }, outer);
  return rawTextEnd(s, open.end, name);
}
