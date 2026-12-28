// ── Lens scans other origins' elements in linear time ───────────────────────
// lensText and lensMarkdown read pages up to 2 MB that whoever owns the other
// origin wrote. Until 2026-11-18 they found elements with regexes like
// /<pre[^>]*>([\s\S]*?)<\/pre>/gi, which rescan to the end of the input from
// every opener that has no closer: "<pre>" repeated 64,000 times took 3.6 s in
// Node 26. The budget below is about 50x what the linear scan takes on 256 KB.
import { assert, fastest, test } from "../../../tools/tests/contract-shared.ts";

const BUDGET_MS = 250;

// The regexes lensElements replaced, each given an inner group so the fuzz can
// compare what a callback sees. Group 1 is the name wherever the closer repeats it.
const ORIGINALS = {
  title: [/<title[^>]*>([\s\S]*?)<\/title>/gi, false],
  pre: [/<pre[^>]*>([\s\S]*?)<\/pre>/gi, false],
  code: [/<code[^>]*>([\s\S]*?)<\/code>/gi, false],
  blockquote: [/<blockquote[^>]*>([\s\S]*?)<\/blockquote>/gi, false],
  li: [/<li[^>]*>([\s\S]*?)<\/li>/gi, false],
  heading: [/<h([1-6])[^>]*>([\s\S]*?)<\/h\1>/gi, true],
  link: [/<a\b[^>]*>([\s\S]*?)<\/a>/gi, false],
  strong: [/<(strong|b)\b[^>]*>([\s\S]*?)<\/\1>/gi, true],
  em: [/<(em|i)\b[^>]*>([\s\S]*?)<\/\1>/gi, true],
  comment: [/<!--([\s\S]*?)(?:-->|--!>)/g, false],
  tallySkip: [/<(script|style|template|noscript)\b[^>]*>([\s\S]*?)<\/\1>/gi, true],
  textSkip: [/<(script|style|noscript|template|svg)([\s\S]*?)<\/\1>/gi, true],
  // markdownSkip's name ends where the tokenizer ends one (whitespace, a
  // solidus or the bracket) since 2026-12-01, so `<script-x>` and `</script-x>`
  // are other elements; the reference carries the same boundary.
  markdownSkip: [/<(script|style|noscript|template|svg|head|nav|footer|aside)(?=[\t\n\f\r />])([\s\S]*?)<\/\1(?=[\t\n\f\r />])[^>]*>/gi, true],
} as const;

const TOKENS = [
  ..."<>/!- x\n=\"'".split(""),
  ...["<pre>", "<PRE a=1>", "</pre>", "</Pre>", "<prefix>", "<code>", "</code>", "<blockquote>", "</blockquote>", "<li>", "</li>", "<link>"],
  ...["<h2>", "<H3 id=x>", "</h2>", "</h3>", "</H2>", "<h7>", "<a href=x>", "<a>", "<abbr>", "</a>", "</A>"],
  ...["<b>", "<B>", "</b>", "<br>", "<strong>", "</strong>", "</STRONG>", "<em>", "</em>", "<i>", "</i>", "<img src=y>"],
  ...["<!--", "-->", "--!>", "<!-->", "<script>", "<SCRIPT x>", "</script>", "</script x>", "</scripts>", "<style>", "</style>"],
  ...["<svg", "</svg>", "<head>", "<header>", "</head>", "</header>", "<nav>", "</nav >", "<body>", "<BODY x>", "</body>", "<title>", "</title>"],
];

// mulberry32, seeded so a failure names an input that reproduces.
function random(seed: number) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
function* inputs(count: number, tokens = TOKENS) {
  const next = random(0x1e45);
  for (let n = 0; n < count; n++) {
    let html = "";
    for (let k = Math.floor(next() * 40); k > 0; k--) html += tokens[Math.floor(next() * tokens.length)];
    yield html;
  }
}

test("each element pass finds the matches the regex it replaced found", async () => {
  const { LENS_ELEMENTS, lensReplaceElements } = await import("../lens.ts");
  const mark = (inner: string, name: string, whole: string) => `[${name}|${inner}|${whole}]`;
  for (const html of inputs(4000)) {
    for (const [key, [re, named]] of Object.entries(ORIGINALS)) {
      const want = html.replace(re, (whole, ...groups) => (named ? mark(groups[1], groups[0], whole) : mark(groups[0], "", whole)));
      assert.equal(lensReplaceElements(html, LENS_ELEMENTS[key], mark), want, `${key} on ${JSON.stringify(html)}`);
    }
  }
  assert.equal(lensReplaceElements("<p><B x>bold</b></p>", LENS_ELEMENTS.strong, mark), "<p>[B|bold|<B x>bold</b>]</p>");
});

test("lensBody takes what the greedy <body> match took", async () => {
  const { lensBody } = await import("../lens.ts");
  for (const html of inputs(4000)) {
    assert.equal(lensBody(html), html.match(/<body[^>]*>([\s\S]*)<\/body>/i)?.[1] ?? html, JSON.stringify(html));
  }
  assert.equal(lensBody("<body a>x</body>y</BODY>"), "x</body>y");
  assert.equal(lensBody("<body>x"), "<body>x");
});

// The regexes countTagsWith replaced, each beside the pair it became.
const TAG_COUNTS = [
  [/<a\b[^>]*\shref=/gi, /<a\b[^>]*/gi, /\shref=/i],
  [/<script\b[^>]*type\s*=\s*["']application\/ld\+json["']/gi, /<script\b[^>]*/gi, /type\s*=\s*["']application\/ld\+json["']/i],
  [/<meta[^>]+http-equiv\s*=\s*["']?refresh/gi, /<meta[^>]+/gi, /^<meta[^>]+http-equiv\s*=\s*["']?refresh/i],
  [/<html[^>]*\slang\s*=\s*["']?[a-z]/gi, /<html[^>]*/gi, /\slang\s*=\s*["']?[a-z]/i],
];
const TAG_TOKENS = [
  ...["<", ">", ">", " ", "\n", "x", '"', "<a", "<A ", "<abbr", " href=", "\tHREF=", "href="],
  ...["<script", "<scripts", " type = ", "type=", '"application/ld+json"', "'application/ld+json'"],
  ...["<meta", "<META ", "http-equiv", "http-equiv=refresh", ' = "refresh', "<html", " lang", " lang=en", "=", "'"],
];

test("countTagsWith counts what the joined regex matched", async () => {
  const { countTagsWith } = await import("../lib/text.ts");
  for (const html of inputs(4000, TAG_TOKENS)) {
    for (const [joined, tag, inside] of TAG_COUNTS) {
      assert.equal(countTagsWith(html, tag, inside), (html.match(joined) ?? []).length, `${joined} on ${JSON.stringify(html)}`);
    }
  }
  assert.equal(countTagsWith('<a href="/a">one</a><a name=b><a href=/c', /<a\b[^>]*/gi, /\shref=/i), 2);
});

test("a <pre> loses its trailing newlines and keeps the ones inside", async () => {
  const { lensMarkdown } = await import("../lens.ts");
  assert.equal(lensMarkdown("<pre>\n\na\n\nb\n\n</pre>", "https://x.test/"), "```\n\na\n\nb\n```");
  assert.equal(lensMarkdown("<pre>a\n", "https://x.test/"), "a");
  assert.equal(lensMarkdown("", "https://x.test/"), "");
});

test("documentTally strips comments closed with --!> as well as -->", async () => {
  const { documentTally } = await import("../lens-render.ts");
  assert.equal(documentTally("<p>one<!-- hidden --!> two<!-- also hidden --> three</p>").words, 3);
});

test("lensJsonHead prints the head JSON.stringify prints, however deep the value nests", async () => {
  const { lensJsonHead } = await import("../lens-document.ts");
  const next = random(0x1d);
  const leaves = [null, true, -0, 1e21, 0.1, "", 'a"\n\u2028', "\ud800", {}, []];
  const value = (depth: number): unknown => {
    const kind = Math.floor(next() * (depth > 6 ? 1 : 3));
    if (kind === 0) return leaves[Math.floor(next() * leaves.length)];
    const items = Array.from({ length: Math.floor(next() * 5) }, () => value(depth + 1));
    return kind === 1 ? items : Object.fromEntries(items.map((v, i) => [next() < 0.2 ? String(9 - i) : 'k"' + i, v]));
  };
  for (let n = 0; n < 2000; n++) {
    const v = JSON.parse(JSON.stringify(value(0)));
    for (const max of [0, 1, 40, 12000]) assert.equal(lensJsonHead(v, max), JSON.stringify(v, null, 2).slice(0, max));
  }
  const nested = (depth: number) => JSON.parse("[".repeat(depth) + "]".repeat(depth));
  const head = JSON.stringify(nested(200), null, 2).slice(0, 12000);
  assert.equal(head.length, 12000);
  // JSON.stringify would need 10 GB of indentation here, and throws.
  assert.equal(lensJsonHead(nested(100_000), 12000), head);
});

test("lensText and lensMarkdown stay inside the budget on 256 KB of openers with no closer", async () => {
  const { lensMarkdown, lensText } = await import("../lens.ts");
  const openers = ["<pre>", "<code>", "<h2>", "<blockquote>", "<li>", "<a>", "<b>", "<i>", "<!--x>", "<script>", "<nav>", "<body>"];
  // The rest leave a tail with no ">" in it, which no pass may search: an <img
  // runs [^>]* to the end, and so does every "</nav " the <nav> closer tries.
  const tails = [
    ["", "<img x"],
    ["", "<pre"],
    ["<nav>", "</nav x"],
    ["<pre>", "\n"],
  ];
  for (const [lead, unit] of [...openers.map((unit) => ["", unit]), ...tails]) {
    const html = `<p>kept</p>${lead}${unit.repeat(Math.floor((256 * 1024) / unit.length))}${lead === "<pre>" ? "x</pre>" : ""}`;
    let md = "";
    let text = "";
    const ms = fastest(BUDGET_MS, () => {
      md = lensMarkdown(html, "https://x.test/");
      text = lensText(html);
    });
    assert.ok(ms < BUDGET_MS, `${unit} took ${ms.toFixed(0)} ms on 256 KB`);
    assert.equal(md.slice(0, 4), "kept", unit);
    assert.equal(text.slice(0, 4), "kept", unit);
  }
});

test("documentTally and lensNeed stay inside the budget on tags that never close", async () => {
  const { documentTally } = await import("../lens-render.ts");
  const { lensNeed } = await import("../lens-need.ts");
  // Browser Run serializes a DOM, which copies the text of an <xmp> or a comment
  // raw, so a rendered page can hold every one of these.
  for (const unit of ["<a ", "<script ", "<script>", "<!--", "<meta ", "<html "]) {
    const html = `<p>kept</p><xmp>${unit.repeat(Math.floor((256 * 1024) / unit.length))}</xmp>`;
    let links = -1;
    const ms = fastest(BUDGET_MS, () => {
      links = documentTally(html).links;
      lensNeed({ anatomy: { rawHtml: html } });
    });
    assert.ok(ms < BUDGET_MS, `${unit} took ${ms.toFixed(0)} ms on 256 KB`);
    assert.equal(links, 0, unit);
  }
});
