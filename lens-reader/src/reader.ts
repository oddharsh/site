// lens-reader/src/reader.ts — the extraction itself, kept free of any Worker
// entrypoint concern so the test suite can import it directly.
//
// The split is not stylistic. A Worker entrypoint module may export ONLY the
// default handler and Durable Object / Workflow classes: workerd rejects a
// named value export outright with
//
//   Uncaught TypeError: Incorrect type for map entry 'READER_LIMIT_PER_MIN':
//   the provided value is not of type 'function or ExportedHandler'.
//
// so the constants and helpers the contract tests assert against cannot live
// beside `export default { fetch }`. Same shape as lib/tui.ts: pure module,
// three callers (the Worker, the tests, and anything that wants the numbers).
// The package barrel also loads isProbablyReaderable, which this Worker never
// calls. The exact dependency pin makes the direct extractor entry stable and
// keeps that separate heuristic out of the deployed bundle.
import Readability from "@mozilla/readability/Readability.js";
// A first-party DOM fitted to what this file and Readability actually call,
// over the same htmlparser2 linkedom used. See src/dom.ts for the surface count
// and test/dom-differential.test.ts for the parity gate that keeps it honest.
import { parseHTML } from "./dom.ts";
import { fetchFollowingPublicRedirects, readBytesCapped, validateLensTarget } from "../../src/worker/lib/public-fetch.ts";
import { stripTags } from "../../src/worker/lib/text.ts";

// Errors whose MESSAGE is deliberately written for the visitor. Everything else
// that escapes `read()` is an internal failure whose text is not ours to publish:
// CodeQL flagged the old `String(error.message)` return as information exposure
// through a stack trace, and it was right — a fetch or parse failure carries
// runtime detail, and this route answers an unauthenticated public request.
//
// The distinction is not cosmetic. The pane's whole job is naming WHOSE fault a
// failure was, so collapsing everything to "something went wrong" would cost the
// feature its point; publishing raw internals would cost more.
export class ReaderError extends Error {
  // The visitor-facing marker test/reader.test.ts asserts; index.ts gates on
  // `instanceof ReaderError`. Declared because a .ts class must declare a field
  // it assigns, and a bare field declaration erases.
  visitorFacing: boolean;

  constructor(message) {
    super(message);
    this.name = "ReaderError";
    this.visitorFacing = true;
  }
}

export const BOT_UA = "AadharshBot/1.0 (+https://aadhar.sh/bot)";
export const EXTRACTOR = { name: "readability", version: "0.6.0" };
export const READER_LIMIT_PER_MIN = 10;
export const FETCH_TIMEOUT_MS = 8000;
export const BODY_CAP = 2 * 1024 * 1024; // same 2MB ceiling /lens/fetch reads to
export const MARKDOWN_CAP = 120 * 1024; // same cap the Browser view puts on content

export const READER_NOTE =
  "Readability is a third-party extractor (Apache-2.0, mozilla/readability), the engine behind " +
  "Firefox Reader View. What it returns is its OPINION of which part of the page is the article, " +
  "never what the server sent. /lens's Machine view is the served bytes; this pane is the reading " +
  "view, and the gap between them is the point.";

// ── the read ────────────────────────────────────────────────────────────────

// The network deadline covers headers AND the capped body. Clearing it after
// fetch() resolves leaves a server that sends headers and stalls holding the
// Reader request indefinitely.
async function fetchSource(targetUrl) {
  const deadline = AbortSignal.timeout(FETCH_TIMEOUT_MS);
  try {
    const followed = await fetchFollowingPublicRedirects(
      targetUrl,
      () => ({
        headers: {
          "user-agent": BOT_UA,
          accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
          "accept-language": "en-US,en;q=0.9",
        },
        signal: deadline,
      }),
      validateLensTarget,
      20,
    ); // Preserve native fetch's redirect allowance.
    if (!followed.ok) {
      throw new ReaderError("That URL redirected somewhere this reader will not follow.");
    }
    const { response, finalUrl } = followed;
    const body = await readBytesCapped(response, BODY_CAP);
    return { response, html: body ? new TextDecoder().decode(body.bytes) : "", finalUrl };
  } catch (error) {
    if (error instanceof ReaderError) throw error;
    // The two failures a visitor can actually cause, named rather than leaked.
    if (error && error.name === "TimeoutError") {
      throw new ReaderError(`That page did not respond within ${FETCH_TIMEOUT_MS / 1000}s.`);
    }
    throw new ReaderError("That URL could not be fetched (DNS, TLS, or the host refused the connection).");
  }
}

export async function read(targetUrl) {
  const t0 = Date.now();
  const { response, html, finalUrl } = await fetchSource(targetUrl);
  const contentType = response.headers.get("content-type") || "";
  const fetchMs = Date.now() - t0;

  if (!/html|xml/i.test(contentType)) {
    // An extractor has nothing to say about JSON or plain text. Refusing is more
    // honest than running the heuristic over a body it was never meant for.
    return {
      ok: true,
      url: targetUrl,
      finalUrl,
      status: response.status,
      contentType,
      extractor: EXTRACTOR,
      note: READER_NOTE,
      skipped: "not-html",
      source: tally(html),
      ms: { fetch: fetchMs },
    };
  }

  // Readability REWRITES the document it is given (it strips, unwraps and
  // re-parents nodes in place). Snapshot the small list of control labels
  // BEFORE extraction rather than keeping a second complete DOM alive just to
  // query it later. Those labels are the only source state the comparison needs.
  // Measured over the 36 repository documents Readability can extract: seven
  // alternating 72-conversion trials moved the median 1482.4 -> 1182.6ms
  // (20.2% less CPU), with exact title/content/Markdown/control parity.
  const t1 = Date.now();
  const { document: working } = parseHTML(html);
  fillIn(working);
  const controlLabels = collectControlLabels(working);
  const parseMs = Date.now() - t1;

  const t2 = Date.now();
  let articleNode;
  const result =
    new Readability(working, {
      charThreshold: 500,
      // Readability calls its serializer with the finished article node. Keep that
      // node while returning the same innerHTML its default serializer returns, so
      // the public `content` contract does not move and Markdown can skip reparsing
      // the exact HTML Readability just serialized.
      serializer(element) {
        articleNode = element;
        return element.innerHTML;
      },
      // A TypeScript cast, because a .ts file ignores JSDoc: the `@type` cast #514
      // put here went inert when the file became .ts (#528), and the five
      // `.parse()` property reads below stopped typechecking.
    }).parse() || ({} as Partial<NonNullable<ReturnType<Readability["parse"]>>>);
  const extractMs = Date.now() - t2;

  const contentHtml = String(result.content || "");
  const t3 = Date.now();
  const markdown = articleNode ? toMarkdown(articleNode) : "";
  const markdownMs = Date.now() - t3;

  // BOTH word counts come from the same function on the same request. Comparing
  // this against a number lens.js computed would be comparing two codebases'
  // definitions of "word" and calling the difference an extraction loss.
  const source = tally(html);
  const kept = { words: countWords(textOf(contentHtml)), bytes: contentHtml.length };
  const title = str(result.title, 300);
  const controls = countControls(controlLabels, contentHtml);
  const recovery = scoreExtraction({ source, kept, controls, title, markdown });

  return {
    ok: true,
    url: targetUrl,
    finalUrl,
    status: response.status,
    contentType,
    redirected: finalUrl !== targetUrl,
    extractor: EXTRACTOR,
    note: READER_NOTE,
    title,
    author: str(result.byline, 200),
    published: str(result.publishedTime, 100),
    site: str(result.siteName, 200),
    source,
    kept,
    dropped: {
      words: Math.max(0, source.words - kept.words),
      pct: source.words ? Math.round(((source.words - kept.words) / source.words) * 100) : null,
    },
    // The readout this lens exists for, beyond the word gap. An extractor that
    // hands a live demo's control labels over as prose gives an agent no way to
    // tell a label from a sentence, which is exactly the failure
    // `tools/lib/html-to-md.ts` rule 2 refuses.
    //
    // Measured 2026-08-14 over a five-page corpus, this is where the
    // extractor swap paid: on /garage/horizon Defuddle leaked 14 of 26 distinct
    // control labels and Readability leaks 3. It is NOT a uniform win, which is
    // why this number stays on the payload rather than being retired as solved:
    // on stripe.com Readability leaks 5 where Defuddle leaked 2.
    controls,
    recovery,
    markdown: markdown.slice(0, MARKDOWN_CAP),
    markdownTruncated: markdown.length > MARKDOWN_CAP,
    ms: { fetch: fetchMs, parse: parseMs, extract: extractMs, markdown: markdownMs },
  };
}

type PageDocument = ReturnType<typeof parseHTML>["document"];
type PageNode = PageDocument["childNodes"][number];

const HEAD_TAGS = new Set(["BASE", "LINK", "META", "NOSCRIPT", "SCRIPT", "STYLE", "TEMPLATE", "TITLE"]);

/** HTML lets a page leave out <html>, <head> and <body>. A browser fills them in
 *  and src/dom.ts doesn't, so Readability found no article in such a page, or
 *  threw walking up to a <body> that wasn't there. */
function fillIn(document: PageDocument) {
  const child = (parent: PageNode, tag: string) => parent.children.find((el) => el.tagName === tag) ?? document.createElement(tag.toLowerCase());
  const html = child(document, "HTML");
  const root = html.parentNode ? html : document;
  const head = child(root, "HEAD");
  const body = child(root, "BODY");
  if (html.parentNode && head.parentNode && body.parentNode) return;
  const nodes = root.childNodes.flatMap((node) => (node === head || node === body ? node.childNodes : [node]));
  const split = nodes.findIndex(({ nodeType, tagName = "", data = "" }: PageNode & { tagName?: string; data?: string }) =>
    nodeType === 1 ? !HEAD_TAGS.has(tagName) : nodeType === 3 && data.trim(),
  );
  nodes.forEach((node, i) => (split < 0 || i < split ? head : body).appendChild(node));
  html.appendChild(head);
  html.appendChild(body);
  document.appendChild(html);
}

// ── markdown, over Readability's finished DOM ───────────────────────────────

// This is deliberately a focused serializer rather than a general HTML parser.
// src/dom.ts has already parsed hostile HTML, and Readability has already reduced
// that document to an article node. Walking that node directly covers the prose
// vocabulary an article can carry without cloning the tree or bringing a second
// DOM implementation into node_modules. Unknown elements are transparent, so a
// new semantic wrapper keeps its text instead of disappearing.
// `tools/lib/html-to-md.ts` is intentionally not shared: it parses this
// repository's closed authored-HTML set and applies site-specific CSS/chrome
// rules, while this boundary receives arbitrary DOM already reduced by
// Readability. Importing it would add a second parser and the wrong policy.
export function toMarkdown(root) {
  return tidyMarkdown(markdownChildren(root)).trim();
}

const MD_DROP = new Set(["script", "style"]);
const MD_BLOCK = new Set([
  "address",
  "article",
  "aside",
  "body",
  "caption",
  "details",
  "div",
  "figcaption",
  "figure",
  "fieldset",
  "footer",
  "form",
  "header",
  "li",
  "main",
  "nav",
  "output",
  "section",
  "summary",
  "table",
  "tbody",
  "td",
  "tfoot",
  "th",
  "thead",
  "tr",
]);

const nodeName = (node) => String((node && node.nodeName) || "").toLowerCase();
const childrenOf = (node) => Array.from((node && node.childNodes) || []);
const attr = (node, name) => String((node && node.getAttribute && node.getAttribute(name)) || "");

function tidyMarkdown(value) {
  return String(value)
    .replace(/\u00a0/g, " ")
    .replace(/(?<![ \t])[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n");
}

function escapeMarkdown(value) {
  return String(value)
    .replace(/\s+/g, " ")
    .replace(/([\\`*_[\]<>])/g, "\\$1")
    .replace(/^(\s*)([#>+-]|\d+\.)\s/gm, "$1\\$2 ");
}

function longestRun(value, char) {
  let best = 0;
  let run = 0;
  for (const current of String(value)) {
    run = current === char ? run + 1 : 0;
    if (run > best) best = run;
  }
  return best;
}

// ONE escaper for both link destinations, because they had drifted apart the day
// they were written: the anchor escaped backslash before `)` and the image escaped
// only `)`. That is not cosmetic. An src of `a\)b` came out as `a\\)b`, where the
// input's own backslash pairs with the escape and leaves the paren bare, so the
// link closes early and the rest of the URL lands in the prose. Order matters:
// backslash FIRST, or the escapes escape each other. CodeQL's
// js/incomplete-sanitization caught the image half.
function mdDestination(value) {
  return String(value || "")
    .replace(/\\/g, "\\\\")
    .replace(/\)/g, "\\)");
}

function mdTitle(value) {
  const title = String(value || "");
  return title ? ` "${title.replace(/([\\"])/g, "\\$1")}"` : "";
}

function codeSpan(value) {
  const text = String(value || "");
  if (!text) return "";
  const fence = "`".repeat(longestRun(text, "`") + 1);
  const pad = text.includes("`") || /^\s|\s$/.test(text) ? " " : "";
  return `${fence}${pad}${text}${pad}${fence}`;
}

function markdownChildren(node) {
  return childrenOf(node).map(markdownNode).join("");
}

function markdownList(node, ordered) {
  const start = ordered ? Math.max(1, Number(attr(node, "start")) || 1) : 1;
  const items = childrenOf(node).filter((child) => nodeName(child) === "li");
  const lines = items.map((item, index) => {
    const marker = ordered ? `${start + index}.` : "-";
    const body = tidyMarkdown(markdownChildren(item)).trim();
    const indent = " ".repeat(marker.length + 1);
    return `${marker} ${body.replace(/\n/g, `\n${indent}`)}`;
  });
  return lines.length ? `\n\n${lines.join("\n")}\n\n` : "";
}

function markdownNode(node) {
  if (!node) return "";
  if (node.nodeType === 3) return escapeMarkdown(node.nodeValue || "");
  if (node.nodeType !== 1) return markdownChildren(node);

  const tag = nodeName(node);
  if (MD_DROP.has(tag)) return "";
  const inner = () => markdownChildren(node);
  const inline = () => inner().trim();

  if (/^h[1-6]$/.test(tag)) {
    const value = inline();
    return value ? `\n\n${"#".repeat(Number(tag[1]))} ${value}\n\n` : "";
  }
  if (MD_BLOCK.has(tag) || tag === "p") return `\n\n${inner()}\n\n`;

  switch (tag) {
    case "br":
      return "  \n";
    case "hr":
      return "\n\n---\n\n";
    case "strong":
    case "b": {
      const value = inline();
      return value ? `**${value}**` : "";
    }
    case "em":
    case "i":
    case "cite": {
      const value = inline();
      return value ? `*${value}*` : "";
    }
    case "del":
    case "s": {
      const value = inline();
      return value ? `~~${value}~~` : "";
    }
    case "code":
      return codeSpan(node.textContent);
    case "pre": {
      const value = String(node.textContent || "")
        .replace(/^\n/, "")
        .trimEnd();
      if (!value) return "";
      const fence = "`".repeat(Math.max(3, longestRun(value, "`") + 1));
      const code = childrenOf(node).find((child) => nodeName(child) === "code");
      const language = (attr(code, "class").match(/(?:^|\s)language-([\w-]+)/) || [])[1] || "";
      return `\n\n${fence}${language}\n${value}\n${fence}\n\n`;
    }
    case "a": {
      const label = inline();
      const href = attr(node, "href");
      const title = attr(node, "title");
      if (!href || /^javascript:/i.test(href)) return label;
      if (!label && !title) return "";
      return `[${label}](${mdDestination(href)}${mdTitle(title)})`;
    }
    case "img": {
      const src = attr(node, "src");
      const alt = attr(node, "alt").replace(/([\\[\]])/g, "\\$1");
      return src ? `![${alt}](${mdDestination(src)}${mdTitle(attr(node, "title"))})` : "";
    }
    case "blockquote": {
      const value = tidyMarkdown(inner()).trim();
      return value
        ? `\n\n${value
            .split("\n")
            .map((line) => (line ? `> ${line}` : "> "))
            .join("\n")}\n\n`
        : "";
    }
    case "ul":
      return markdownList(node, false);
    case "ol":
      return markdownList(node, true);
    case "dt": {
      const value = inline();
      return value ? `\n\n**${value}**\n` : "";
    }
    case "dd":
      return `\n${inner()}\n\n`;
    default:
      return inner();
  }
}

// ── tally + counting ────────────────────────────────────────────────────────

export function tally(html) {
  const body = String(html).match(/<body[^>]*>([\s\S]*)<\/body>/i);
  const text = textOf(body ? body[1] : String(html));
  return { words: countWords(text), bytes: String(html).length };
}

export function textOf(html) {
  return stripTags(String(html).replace(/<(script|style|noscript|template)[\s\S]*?<\/\1>/gi, " "), " ").replace(/&[a-z#0-9]+;/gi, " ");
}

export function countWords(text) {
  return String(text).split(/\s+/).filter(Boolean).length;
}

// Counts the interactive-control labels the extraction KEPT: labels present in
// the source's controls that also survive into the extracted text. Substring
// matching over-counts a label that is also ordinary prose ("Close"), so the
// number is reported as an upper bound and the pane says so.
export function collectControlLabels(document) {
  try {
    const labels = [...document.querySelectorAll("button, [role=button], input[type=submit], input[type=button]")]
      .map((node) => String(node.textContent || node.getAttribute("value") || "").trim())
      .filter((text) => text.length > 3 && text.length < 60);
    return [...new Set(labels)];
  } catch (_e) {
    return null;
  }
}

export function countControls(labels, contentHtml) {
  if (!Array.isArray(labels)) {
    return { total: 0, kept: 0, note: "controls could not be counted" };
  }
  const extracted = textOf(contentHtml);
  const kept = labels.filter((label) => extracted.includes(label));
  return {
    total: labels.length,
    kept: kept.length,
    examples: kept.slice(0, 6),
    note: "upper bound: a label that is also ordinary prose counts as kept",
  };
}

// Lens's score, derived from Readability's output. Readability does not publish
// a readability grade, so calling this "Readability's score" would give borrowed
// authority to a number it never made. Four binary checks keep the calculation
// legible enough to audit from the pane itself.
export function scoreExtraction({ source, kept, controls, title, markdown }) {
  const sourceWords = Math.max(0, Number(source && source.words) || 0);
  const keptWords = Math.max(0, Number(kept && kept.words) || 0);
  const threshold = sourceWords < 40 ? Math.max(1, Math.ceil(sourceWords * 0.5)) : 40;
  const controlTotal = Math.max(0, Number(controls && controls.total) || 0);
  const controlKept = Math.max(0, Number(controls && controls.kept) || 0);
  const controlRatio = controlTotal ? controlKept / controlTotal : 0;
  const checks = [
    {
      key: "body",
      label: "usable body recovered",
      pass: sourceWords > 0 && keptWords >= threshold,
      detail: `${keptWords} words kept; ${threshold} required for this source`,
    },
    {
      key: "title",
      label: "title recovered",
      pass: !!String(title || "").trim(),
      detail: title ? "Readability returned a title" : "no title returned",
    },
    {
      key: "controls",
      label: "control-label purity",
      pass: controlRatio <= 0.25,
      detail: controlTotal ? `${controlKept} of ${controlTotal} control labels survived` : "no source controls to leak into prose",
    },
    {
      key: "markdown",
      label: "Markdown produced",
      pass: !!String(markdown || "").trim(),
      detail: markdown ? `${String(markdown).length} characters produced` : "the extraction was empty",
    },
  ];
  const passed = checks.filter((check) => check.pass).length;
  return {
    overall: Math.round((passed / checks.length) * 100),
    passed,
    counted: checks.length,
    checks,
    scoringNote: "Lens computes four equally weighted checks from Readability's output; Readability itself does not publish this score.",
  };
}

// ── plumbing ────────────────────────────────────────────────────────────────

function str(value, cap) {
  const s = String(value == null ? "" : value).trim();
  return s ? s.slice(0, cap) : null;
}
