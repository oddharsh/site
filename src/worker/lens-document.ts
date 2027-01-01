// Analyze a capped document without fetching or probing the origin.
import { asRecord } from "./lib/parse.ts";
import { stripTags } from "./lib/text.ts";

// Display limits apply to both HTML and text. Pricing uses full lengths.
export function lensTextPreview(html: string, plainText: string) {
  const text = plainText.slice(0, 24000);
  return { rawHtml: html.slice(0, 80000), text, wordCount: text ? text.split(/\s+/).filter(Boolean).length : 0 };
}

export async function analyzeLensDocument(parseable: string, finalUrl: string, rawBytes: number) {
  const attrs = await lensExtractAttrs(parseable);
  const jsonld = attrs.jsonld.map(lensParseJsonld);
  // Body boundaries are shared. Text and Markdown intentionally omit
  // different elements, while headings and metadata see the whole input.
  const body = lensBody(parseable);
  const fullText = textFromBody(body);
  const anatomy = {
    ...lensTextPreview(parseable, fullText),
    // rawBytes stays the TRUE length. We know it from the fetch even when we
    // decline to parse all of it, and reporting the prefix as the page's size
    // would be a straightforward lie about the thing being measured.
    rawBytes,
    parsedBytes: parseable.length,
    parseTruncated: parseable.length < rawBytes,
    headings: lensHeadings(parseable),
    imgTotal: attrs.imgTotal,
    imgNoAlt: attrs.imgNoAlt,
  };
  const structured = {
    title: lensDecode(lensElements(parseable, LENS_ELEMENTS.title).next().value?.inner ?? "")
      .replace(/\s+/g, " ")
      .trim(),
    meta: attrs.meta,
    og: attrs.og,
    twitter: attrs.twitter,
    jsonld,
    microdata: { itemtypes: [...attrs.microItemtypes], props: [...attrs.microProps] },
    rdfa: { typeof: [...attrs.rdfaTypeof], properties: [...attrs.rdfaProps] },
    microformats: [...attrs.mf],
    relLinks: attrs.relLinks.map((l) => ({ ...l, href: lensAbs(l.href, finalUrl) })),
    parseError: attrs.parseError,
  };
  return { anatomy, structured, markdown: markdownFromBody(body, finalUrl), textLength: fullText.length };
}

// HTMLRewriter hands an attribute back as the page spelled it, so a title kept
// its &#39; and an address with 2 parameters its &amp;.
const lensAttr = (el: Pick<Element, "getAttribute">, name: string) => lensDecode(el.getAttribute(name) || "");

// HTMLRewriter pass for the attribute-driven extraction it's robust at:
// meta/OG/Twitter, JSON-LD script bodies, rel-links, img alt coverage,
// microdata, RDFa, and microformats class tokens.
async function lensExtractAttrs(html) {
  const acc = {
    meta: {},
    og: {},
    twitter: {},
    relLinks: new Array<{ rel: string; href: string; type: string; title: string; hreflang: string }>(),
    jsonld: new Array<string>(),
    microItemtypes: new Set(),
    microProps: new Set(),
    mf: new Set(),
    rdfaTypeof: new Set(),
    rdfaProps: new Set(),
    imgTotal: 0,
    imgNoAlt: 0,
    parseError: undefined as string | undefined,
  };
  let jbuf: string[] | null = null;
  const MF = /^(h|p|u|dt|e)-[a-z0-9]+(?:-[a-z0-9]+)*$/;
  const MF_CLASSIC = /^(vcard|hcard|hcalendar|hentry|hfeed|hreview|hrecipe|hatom|hresume|hproduct|adr|geo)$/;
  const rw = new HTMLRewriter()
    .on("meta", {
      element(el) {
        const name = lensAttr(el, "name").toLowerCase();
        const prop = lensAttr(el, "property").toLowerCase();
        const content = lensAttr(el, "content");
        if (prop.startsWith("og:")) acc.og[prop.slice(3)] = content;
        else if (/^(article|product|book|profile|video|music):/.test(prop)) acc.og[prop] = content;
        else if (name.startsWith("twitter:")) acc.twitter[name.slice(8)] = content;
        else if (name) acc.meta[name] = content;
        else if (prop) acc.meta[prop] = content;
      },
    })
    .on("script", {
      element(el) {
        jbuf = lensAttr(el, "type").toLowerCase() === "application/ld+json" ? [] : null;
      },
      text(t) {
        if (jbuf) {
          jbuf.push(t.text);
          if (t.lastInTextNode) {
            acc.jsonld.push(jbuf.join(""));
            jbuf = null;
          }
        }
      },
    })
    .on("link", {
      element(el) {
        const rel = lensAttr(el, "rel").toLowerCase();
        if (!rel || acc.relLinks.length >= 80) return;
        acc.relLinks.push({
          rel,
          href: lensAttr(el, "href"),
          type: lensAttr(el, "type"),
          title: lensAttr(el, "title"),
          hreflang: lensAttr(el, "hreflang"),
        });
      },
    })
    .on("img", {
      element(el) {
        acc.imgTotal++;
        const alt = el.getAttribute("alt");
        if (alt === null || alt.trim() === "") acc.imgNoAlt++;
      },
    })
    .on("[itemtype]", {
      element(el) {
        const v = el.getAttribute("itemtype");
        if (v && acc.microItemtypes.size < 100) acc.microItemtypes.add(v);
      },
    })
    .on("[itemprop]", {
      element(el) {
        const v = el.getAttribute("itemprop");
        if (v && acc.microProps.size < 200) v.split(/\s+/).forEach((x) => x && acc.microProps.add(x));
      },
    })
    .on("[typeof]", {
      element(el) {
        const v = el.getAttribute("typeof");
        if (v && acc.rdfaTypeof.size < 100) v.split(/\s+/).forEach((x) => x && acc.rdfaTypeof.add(x));
      },
    })
    .on("[property]", {
      element(el) {
        const v = el.getAttribute("property") || "";
        if (acc.rdfaProps.size >= 200) return;
        v.split(/\s+/).forEach((x) => {
          if (x && !/^(og|twitter|article|product|book|profile|video|music):/.test(x)) acc.rdfaProps.add(x);
        });
      },
    })
    .on("[class]", {
      element(el) {
        if (acc.mf.size >= 60) return;
        (el.getAttribute("class") || "").split(/\s+/).forEach((tok) => {
          if (MF.test(tok) || MF_CLASSIC.test(tok)) acc.mf.add(tok);
        });
      },
    });
  try {
    await rw.transform(new Response(html)).arrayBuffer();
  } catch (e) {
    // workerd's parser throws at a <title>, <style>, <iframe> or <noscript> inside
    // a <select>, an SVG flag's <title> in an <option> included, and past 16,384
    // open elements. Bun's does neither. What it read before that still stands, and
    // the text and Markdown never went through it.
    acc.parseError = e instanceof Error ? e.message : String(e);
  }
  return acc;
}

// JSON.stringify(value, null, 2).slice(0, max) for a value JSON.parse returned,
// writing no more than it keeps. Indentation grows with the square of the depth,
// so 8 KB of nested "[" printed 32 MB before the slice (60 ms, 2026-12-26).
// Recursion stops with the budget: depth d is past d * d characters.
export function lensJsonHead(value: unknown, max: number): string {
  let out = "";
  const write = (v: unknown, indent: string) => {
    const record = asRecord(v);
    const items: unknown[] | null = Array.isArray(v) ? v : record && Object.keys(record);
    if (!items) {
      out += JSON.stringify(v);
      return;
    }
    out += record ? "{" : "[";
    for (let i = 0; i < items.length && out.length < max; i++) {
      out += (i ? "," : "") + indent + "  ";
      if (record) out += JSON.stringify(items[i]) + ": ";
      write(record ? record[String(items[i])] : items[i], indent + "  ");
    }
    out += (items.length ? indent : "") + (record ? "}" : "]");
  };
  write(value, "\n");
  return out.slice(0, max);
}

function lensParseJsonld(raw) {
  const trimmed = String(raw || "").trim();
  try {
    const obj = JSON.parse(trimmed);
    const types = new Set();
    (function walk(o) {
      if (!asRecord(o) && !Array.isArray(o)) return;
      if (Array.isArray(o)) return o.forEach(walk);
      if (o["@type"]) [].concat(o["@type"]).forEach((t) => types.add(String(t)));
      for (const k in o) walk(o[k]);
    })(obj);
    return { valid: true, types: [...types], json: lensJsonHead(obj, 12000) };
  } catch (e) {
    return { valid: false, error: (e && e.message) || "parse error", raw: trimmed.slice(0, 3000) };
  }
}

// Lens reads pages written by whoever owns the other origin, so every element
// pattern below has to scan them in linear time. As regexes of the form
// /<pre[^>]*>([\s\S]*?)<\/pre>/gi they did not: each opener with no closer after
// it rescans to the end of the input, and "<pre>" repeated 64,000 times took
// 3.6 s in Node 26 (2026-11-18), with all 15 patterns growing 16x per 4x input.
//
// lensElements finds the matches such a regex finds, in the same order. An opener
// matches one way only (a name, then [^>]* to the first ">"), and its lazy body
// ends at the first closer after it. A closer missing after one point is missing
// after every later one, so each search is remembered instead of rerun. Every
// match ends at a ">", so nothing past the last one is searched; that tail is
// where an opener or closer would otherwise run [^>]* to the end of the input.
//
// It relies on no name in a head being a prefix of another (script, svg), so the
// name an opener matched is the only one it could have matched. The fuzz in
// contract-lens-element-scans-stay-linear.test.ts compares it against the regexes it replaced.
type LensElement = {
  head: RegExp; // global; group 1, when present, is the name the closer repeats
  attrs: boolean; // the opener goes on with [^>]*>
  closer: (name: string) => RegExp; // global, for the lowercased name
};

function* lensElements(html: string, { head, attrs, closer }: LensElement) {
  const src = html.slice(0, html.lastIndexOf(">") + 1);
  const open = new RegExp(head);
  const closers = new Map<string, { re: RegExp; from: number; at: number; end: number }>();
  let gt = -1;
  let m;
  while ((m = open.exec(src))) {
    const name: string = m[1] ?? "";
    let from = open.lastIndex;
    if (attrs) {
      if (gt < from) gt = src.indexOf(">", from);
      if (gt < 0) return;
      from = gt + 1;
    }
    const key = name.toLowerCase();
    let c = closers.get(key);
    if (!c) closers.set(key, (c = { re: closer(key), from: Infinity, at: -1, end: -1 }));
    if (from < c.from || (c.at >= 0 && c.at < from)) {
      c.re.lastIndex = from;
      const hit = c.re.exec(src);
      c.from = from;
      c.at = hit ? hit.index : -1;
      c.end = hit ? c.re.lastIndex : -1;
    }
    if (c.at < 0) {
      open.lastIndex = m.index + 1;
      continue;
    }
    yield { start: m.index, end: c.end, name, inner: src.slice(from, c.at) };
    open.lastIndex = c.end;
  }
}

export function lensReplaceElements(html: string, el: LensElement, fn: (inner: string, name: string, whole: string) => string) {
  let out = "";
  let last = 0;
  for (const m of lensElements(html, el)) {
    out += html.slice(last, m.start) + fn(m.inner, m.name, html.slice(m.start, m.end));
    last = m.end;
  }
  return out + html.slice(last);
}

// html.match(/<body[^>]*>([\s\S]*)<\/body>/i)?.[1] ?? html. The greedy body runs
// to the LAST closer, so the first "<body" decides: if the ">" ending it falls
// after the last "</body>", every later opener's does too.
export function lensBody(html: string) {
  const open = html.search(/<body/i);
  if (open < 0) return html;
  const from = html.indexOf(">", open) + 1;
  let close = -1;
  for (const m of html.matchAll(/<\/body>/gi)) close = m.index;
  return from > 0 && close >= from ? html.slice(from, close) : html;
}

const lensFixedCloser = (closer: RegExp) => () => new RegExp(closer);
const lensNamedCloser = (tail: string) => (name: string) => new RegExp("<\\/" + name + tail, "gi");
const lensPair = (name: string): LensElement => ({
  head: new RegExp("<" + name, "gi"),
  attrs: true,
  closer: lensFixedCloser(new RegExp("<\\/" + name + ">", "gi")),
});
export const LENS_ELEMENTS = {
  title: lensPair("title"),
  pre: lensPair("pre"),
  code: lensPair("code"),
  blockquote: lensPair("blockquote"),
  li: lensPair("li"),
  heading: { head: /<h([1-6])/gi, attrs: true, closer: (level) => new RegExp("<\\/h" + level + ">", "gi") },
  link: { head: /<a\b/gi, attrs: true, closer: lensFixedCloser(/<\/a>/gi) },
  strong: { head: /<(strong|b)\b/gi, attrs: true, closer: lensNamedCloser(">") },
  em: { head: /<(em|i)\b/gi, attrs: true, closer: lensNamedCloser(">") },
  comment: { head: /<!--/g, attrs: false, closer: lensFixedCloser(/-->|--!>/g) },
  tallySkip: { head: /<(script|style|template|noscript)\b/gi, attrs: true, closer: lensNamedCloser(">") },
  textSkip: { head: /<(script|style|noscript|template|svg)/gi, attrs: false, closer: lensNamedCloser(">") },
  markdownSkip: {
    head: /<(script|style|noscript|template|svg|head|nav|footer|aside)(?=[\t\n\f\r />])/gi,
    attrs: false,
    closer: lensNamedCloser("(?=[\\t\\n\\f\\r />])[^>]*>"),
  },
} satisfies Record<string, LensElement>;

function lensHeadings(html) {
  const out: { level: number; text: string }[] = [];
  for (const m of lensElements(html, LENS_ELEMENTS.heading)) {
    if (out.length >= 250) break;
    const txt = lensStripInline(m.inner).trim();
    if (txt) out.push({ level: +m.name, text: txt.slice(0, 300) });
  }
  return out;
}

export function lensText(html) {
  return textFromBody(lensBody(html));
}

function textFromBody(body: string) {
  const s = stripTags(
    lensReplaceElements(body, LENS_ELEMENTS.textSkip, () => " "),
    " ",
  );
  return lensDecode(s).replace(/\s+/g, " ").trim();
}

// An end tag may carry attributes, so `</script bar>` closes a script element as
// surely as `</script>` does. The closers below are `<\/tag\b[^>]*>` for that reason;
// spelling one `<\/script\s*>` hands the whole body through into the markdown.
//
// CodeQL asks for a second thing here and does not get it, so the reasoning is
// recorded rather than argued again every time the file moves. It flags each strip
// below as js/incomplete-multi-character-sanitization, wanting a fixpoint loop,
// because removing a span can RE-FORM what was removed out of what is left either
// side. That really happens: one pass of the comment strip over `<p>a<!-<!--x-->-</p>`
// leaves `<p>a<!--</p>`, since the match starts at the INNER opener.
//
// It is unreachable anyway, twice over. The re-formed opener is eaten by the generic
// `<[^>]+>` strip further down (`<!--</p>` matches whole), and that strip is itself
// already a fixpoint: its match runs from a `<` to the next `>`, so any `<` surviving
// a pass has no `>` after it and a second pass cannot match. Looping all three cost a
// MEASURED 6.29ms against 5.72ms on a 256KB page, node, same V8 — 10% of the
// CPU-bound half of a scan, on the path LENS_PARSE_CAP exists to keep under the 10ms
// Workers ceiling. That is a real bill for a bug nothing can reach.
//
// What would change the answer: narrowing any pattern here (a literal `/<script>/g`
// re-forms and is NOT self-limiting), or the output ever reaching a parser instead of
// pre() -> esc(). Add the loop then, and delete this paragraph.

// best-effort, dependency-free HTML→Markdown, roughly what a basic LLM scraper
// ingests. The high-fidelity read is a deliberate SEPARATE surface rather than a
// v2 of this one: /lens/read runs Readability in the lens-reader Worker, because
// a real extractor needs a DOM, ~46 KiB gzip there (lens-reader/src/index.ts). This stays
// crude on purpose, since the AI view is showing what a crude scraper sees.
export function lensMarkdown(html, baseUrl) {
  return markdownFromBody(lensBody(html), baseUrl);
}

function markdownFromBody(body: string, baseUrl: string) {
  let s = lensReplaceElements(body, LENS_ELEMENTS.comment, () => "");
  s = lensReplaceElements(s, LENS_ELEMENTS.markdownSkip, () => "");
  s = lensReplaceElements(s, LENS_ELEMENTS.pre, (i) => "\n\n```\n" + lensDecode(stripTags(i, "")).replace(/(?<!\n)\n+$/, "") + "\n```\n\n");
  s = lensReplaceElements(s, LENS_ELEMENTS.code, (i) => "`" + lensStripInline(i).trim() + "`");
  s = s.replace(/<br\s*\/?>/gi, "\n");
  s = s.replace(/<hr\s*\/?>/gi, "\n\n---\n\n");
  s = lensReplaceElements(s, LENS_ELEMENTS.heading, (i, l) => "\n\n" + "#".repeat(+l) + " " + lensStripInline(i).trim() + "\n\n");
  s = lensReplaceElements(s, LENS_ELEMENTS.blockquote, (i) => "\n\n> " + lensStripInline(i).trim().replace(/\n+/g, "\n> ") + "\n\n");
  s = lensReplaceElements(s, LENS_ELEMENTS.li, (i) => "- " + lensStripInline(i).trim() + "\n");
  // An <img with no ">" after it runs [^>]* to the end, once per opener, so the
  // tail past the last ">" (which holds no match) skips the regex.
  const imgEnd = s.lastIndexOf(">") + 1;
  s =
    s.slice(0, imgEnd).replace(/<img\b[^>]*>/gi, (m) => {
      const alt = lensTagAttr(m, "alt");
      const src = lensAbs(lensTagAttr(m, "src"), baseUrl);
      return src ? `![${alt}](${src})` : "";
    }) + s.slice(imgEnd);
  s = lensReplaceElements(s, LENS_ELEMENTS.link, (i, _, m) => {
    const href = lensAbs(lensTagAttr(m, "href"), baseUrl);
    const txt = lensStripInline(i).trim();
    if (!txt) return "";
    return href ? `[${txt}](${href})` : txt;
  });
  s = lensReplaceElements(s, LENS_ELEMENTS.strong, (i) => "**" + lensStripInline(i).trim() + "**");
  s = lensReplaceElements(s, LENS_ELEMENTS.em, (i) => "*" + lensStripInline(i).trim() + "*");
  s = s.replace(/<\/(p|div|section|article|header|main|ul|ol|table|tr|h[1-6])>/gi, "\n\n");
  s = stripTags(s, "");
  s = lensDecode(s);
  s = s
    .replace(/(?<![ \t])[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .replace(/[ \t]{2,}/g, " ");
  return s.trim();
}

function lensStripInline(h) {
  return lensDecode(stripTags(String(h), " ")).replace(/\s+/g, " ");
}

// Built once per name: lensMarkdown asks for alt, src and href on every
// <img> and <a> of a crawled page.
const TAG_ATTR_RE = new Map<string, RegExp>();
function lensTagAttr(tag, name) {
  let re = TAG_ATTR_RE.get(name);
  if (!re) TAG_ATTR_RE.set(name, (re = new RegExp(name + "\\s*=\\s*(\"([^\"]*)\"|'([^']*)'|([^\\s>]+))", "i")));
  const m = String(tag).match(re);
  return m ? (m[2] ?? m[3] ?? m[4] ?? "") : "";
}

// An address that won't resolve is shown as the page wrote it.
const lensAbs = (href: string, base: string) => (href ? (URL.parse(href, base)?.toString() ?? href) : href);

const entities = { lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", mdash: "—", ndash: "–", hellip: "…" };

function lensDecode(value) {
  const s = String(value);
  if (!s.includes("&")) return s;
  // Keep decimal, hexadecimal and ampersand decoding in that order.
  // A decoded ampersand can itself introduce the next escape.
  return s
    .replace(/&(lt|gt|quot|apos|nbsp|mdash|ndash|hellip);/g, (_, name) => entities[name])
    .replace(/&#(\d+);/g, (m, n) => {
      try {
        return String.fromCodePoint(+n);
      } catch {
        return m;
      }
    })
    .replace(/&#x([0-9a-f]+);/gi, (m, n) => {
      try {
        return String.fromCodePoint(parseInt(n, 16));
      } catch {
        return m;
      }
    })
    .replace(/&amp;/g, "&");
}
