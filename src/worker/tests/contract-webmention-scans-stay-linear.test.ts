// ── a webmention source is read in linear time, with the answers unchanged ──
// Anyone can POST /webmention with a page of theirs, and up to 512 KB of it goes
// through linksTo and parseSource. Until 2026-12-26 several of their scans went
// back to the start or on to the end from every opener they couldn't match:
// 128 KB of "<a " took linksTo 3.3 s in Node 26. The fuzz pins each scan to the
// regex or the scan it replaced. linksTo decides whether a mention is real, so
// it has to agree on every input.
import { assert, test } from "../../../tools/tests/contract-shared.ts";
import { rng } from "../../../tools/lib/sim-world.ts";
import { parseMf2 } from "../lib/mf2.ts";
import { findEndpointIn } from "../webmention-send.ts";
import { documentContent, excerptAround, linksTo, parseSource } from "../webmention.ts";

const target = "https://aadhar.sh/writing/in-flux";
const source = "https://mari.example/notes/post";

const TOKENS = [
  ...["<", ">", "/", " ", "x", "=", '"', "'", "\n", "\u00a0", "text ", "y".repeat(1199)],
  ...["<a ", "<A\n", "<a", "<abbr ", "href=", "HREF =", "data-href=", "href", `"${target}"`, `'${target}'`, target, `"${target}`],
  ...[`<a href="${target}">`, `<a title=">" href='${target}'>`, "</a>", "<x<svg>", "<b<svg >", "</x>", "</b>", "<g>", "</g>"],
  ...["<script ", "<script>", "</script>", "</script ", "<style>", "</style x>", "<svg ", "<svg>", "</svg>", "<noscript>", "</noscript>"],
  ...["<!--", "-->", "--!>", "<!-->", 'class="e-content">', 'class="a e-content b"', 'CLASS="', 'class="xe-content">', "e-content"],
  ...["<link ", " rel=webmention", ' rel="x webmention"', "href=/wm", "<a rel=webmention href=/e>"],
];
const HEADER_TOKENS = [
  "<",
  ">",
  ",",
  ", ",
  ";",
  "rel=webmention",
  'rel="webmention"',
  "rel='a webmention'",
  "rel=me",
  "<https://a.example/w>",
  "</a,b>",
  'title="x, y"',
];
function* pages(seed: number, count: number, tokens = TOKENS) {
  const r = rng(seed);
  for (let n = 0; n < count; n++) {
    let html = "";
    for (let k = r.int(1, 16); k > 0; k--) html += r.pick(tokens);
    yield html;
  }
}

// Three of the scans as they were, so the fuzz has something to agree with.
function linksToByRegex(html: string) {
  for (const m of documentContent(html).matchAll(/<a\b[^>]*\bhref\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi)) {
    const url = URL.parse(m[1].replace(/^["']|["']$/g, "").trim() || "mailto:x", source);
    if (url && `${url.protocol}//${url.hostname}${url.pathname.replace(/\/$/, "")}` === target) return true;
  }
  return false;
}
function excerptByRegex(html: string) {
  const stripped = html
    .replace(/<script(?=[\t\n\f\r />])[\s\S]*?<\/script(?=[\t\n\f\r />])[^>]*>/gi, " ")
    .replace(/<style(?=[\t\n\f\r />])[\s\S]*?<\/style(?=[\t\n\f\r />])[^>]*>/gi, " ")
    .replace(/<svg(?=[\t\n\f\r />])[\s\S]*?<\/svg(?=[\t\n\f\r />])[^>]*>/gi, " ")
    .replace(/<noscript(?=[\t\n\f\r />])[\s\S]*?<\/noscript(?=[\t\n\f\r />])[^>]*>/gi, " ")
    .replace(/<!--[\s\S]*?(?:-->|--!>)/g, " ");
  const hay = stripped.match(/class="[^"]*\be-content\b[^"]*"[^>]*>([\s\S]{0,1200})</i)?.[1] || stripped;
  const idx = hay.indexOf(target);
  const start = Math.max(0, idx - 400);
  let slice = idx === -1 ? hay.slice(0, 1200) : hay.slice(start, idx + 400);
  const [lt, gt] = [slice.indexOf("<"), slice.indexOf(">")];
  if (start > 0 && gt !== -1 && (lt === -1 || gt < lt)) slice = slice.slice(gt + 1);
  const text = slice.replace(/<[^>]*$/, "").replace(/<(?:[^>"']|"[^"]*"|'[^']*')*>/g, " ");
  return text.replace(/\s+/g, " ").trim().slice(0, 320);
}
const endpointTagsByRegex = (html: string) => html.replace(/<!--[\s\S]*?(?:-->|--!>)/g, " ").match(/<(?:link|a)\b[^>]*>/gi) ?? [];

test("each scan answers what the regex it replaced answered", () => {
  const found = { linked: 0, unlinked: 0, excerpt: 0, endpoint: 0 };
  for (const html of pages(0x1226, 6000)) {
    const page = JSON.stringify(html);
    const linked = linksToByRegex(html);
    found[linked ? "linked" : "unlinked"]++;
    assert.equal(linksTo(html, target, source), linked, `linksTo of ${page}`);

    const excerpt = excerptByRegex(html);
    if (excerpt) found.excerpt++;
    assert.equal(excerptAround(html, target), excerpt, `excerpt of ${page}`);

    // Each whole tag alone, in order: the first to name an endpoint is the page's.
    let endpoint: string | null = null;
    for (const tag of endpointTagsByRegex(html)) endpoint ??= findEndpointIn(tag, null, source);
    if (endpoint) found.endpoint++;
    assert.equal(findEndpointIn(html, null, source), endpoint, `endpoint of ${page}`);
  }
  for (const [scan, n] of Object.entries(found)) assert.ok(n > 300, `only ${n} ${scan} cases, so the fuzz barely ran that path`);

  const entry = (text: string) => excerptAround(`before <p class="e-content">${text}</p>`, target);
  assert.equal(entry("y ".repeat(600)), "y ".repeat(160), "1,200 characters before the < are the entry's");
  assert.equal(entry(`${" ".repeat(1199)}z`), "z", "the 1,200th character is in");
  assert.equal(entry(`${"y ".repeat(600)}y`), `before ${"y ".repeat(156)}y`, "past 1,200 the whole page is read");
});

test("a Link header splits into the links the regex split it into", () => {
  let found = 0;
  for (const header of pages(0x1227, 6000, HEADER_TOKENS)) {
    // Each part alone, in order: the first to name an endpoint is the header's.
    let endpoint: string | null = null;
    for (const part of header.split(/,(?![^<]*>)/)) endpoint ??= findEndpointIn("", part, source);
    if (endpoint) found++;
    assert.equal(findEndpointIn("", header, source), endpoint, `endpoint of ${JSON.stringify(header)}`);
  }
  assert.ok(found > 300, `only ${found} endpoints, so the fuzz barely ran that path`);
});

// Every property on an element is what it would be if the element named it alone.
test("properties that share an element each read it as if alone", () => {
  const r = rng(0x1228);
  const bodies = ["one", "<i>two</i>", '<i class="value">2026-01-02</i><i class="value">10:30</i>', '<img src="/i" alt="pic">', '<b class="p-z">z</b>', ""];
  const attrs = ["", ' title="t"', ' value="v"', ' datetime="2026-03-04"', ' href="/h" src="/s" alt="a" data="/d"'];
  for (let n = 0; n < 3000; n++) {
    const props = Array.from({ length: r.int(2, 6) }, () => r.pick(["p", "u", "dt", "e"]) + r.pick(["-a", "-b", "-c"]));
    const root = r.pick(["", "", "h-card", "h-x"]);
    const [tag, attr, body] = [r.pick(["b", "a", "data", "abbr", "time", "p", "object"]), r.pick(attrs), r.pick(bodies)];
    const read = (classes: string[]) =>
      parseMf2(`<div class="h-entry"><${tag} class="${[root, ...classes].join(" ")}"${attr}>${body}</${tag}></div>`, source).items[0].properties;
    const alone: Record<string, unknown[]> = {};
    for (const prop of new Set(props)) (alone[prop.slice(-1)] ||= []).push(...read([prop])[prop.slice(-1)]);
    const { a, b, c } = read(props);
    assert.deepEqual({ a, b, c }, { a: alone.a, b: alone.b, c: alone.c }, `${root} ${props.join(" ")} on <${tag}${attr}>${body}`);
  }
});

test("a rel lists each href once, in page order", () => {
  const page = '<a rel="me author" href="/b">x</a><link rel=me href="/a"><a rel="ME me" href="/b">y</a><a rel=author href="/a">z</a>';
  const [a, b] = ["https://mari.example/a", "https://mari.example/b"];
  assert.deepEqual(parseMf2(page, source).rels, { me: [b, a], author: [b, a] });
});

test("one element read for several properties gives each its own value", () => {
  const page = '<div class="h-entry"><b class="p-a p-b e-c e-d dt-f u-g p-a"><i>one</i></b><p class="p-h e-k h-card">two</p></div>';
  const card = { type: ["h-card"], properties: { name: ["two"] }, implied: ["name"] };
  assert.deepEqual(parseMf2(page, source).items[0].properties, {
    a: ["one"],
    b: ["one"],
    c: [{ html: "<i>one</i>", value: "one" }],
    d: [{ html: "<i>one</i>", value: "one" }],
    f: ["one"],
    g: ["https://mari.example/notes/one"],
    h: [{ ...card, value: "two" }],
    k: [{ ...card, value: "two", html: "two" }],
  });
});

// CPU time, so a loaded runner that parks this process doesn't count against it.
// Each shape took 2 to 115 ms on 2026-12-26 and 2.5 s or more before it, in Node 26
// and in Bun, so the line sits 8x above one and 2.5x below the other. The three
// shapes whose old scans were cheapest get the full 512 KB a source can send.
const BUDGET_MS = 1000;
const SIZE = 256 * 1024;
const fill = (unit: string, size = SIZE) => unit.repeat(Math.floor(size / unit.length));
const classes = (size: number) =>
  Array.from({ length: Math.floor(size / 8) }, (_, i) => `p-${i.toString(2).padStart(16, "0").replaceAll("0", "a").replaceAll("1", "b")}`).join(" ");

const HOSTILE: [string, () => string][] = [
  ["<a with no >", () => fill("<a ")],
  ["<!-- never closed", () => fill("<!--")],
  ["<script closed with no >", () => `<script>${fill("</script ", 2 * SIZE)}`],
  ["e-content classes with no >", () => fill('class="e-content" ', 2 * SIZE)],
  ["one class naming e-content", () => `class="${fill("e-content ", 2 * SIZE)}`],
  ["commas, as a Link header", () => fill(",")],
  ["p-* classes on one element", () => `<div class="h-entry"><b class="${classes(SIZE / 2)}">${fill("<br>", SIZE / 2)}`],
];
for (const [label, page] of HOSTILE) {
  test(`a hostile source of ${label} is read inside the budget`, () => {
    const html = page();
    const start = process.cpuUsage();
    assert.equal(linksTo(html, target, source), false);
    parseSource(html, source, target);
    findEndpointIn(html, null, source);
    findEndpointIn("", html, source);
    const { user, system } = process.cpuUsage(start);
    const ms = (user + system) / 1000;
    assert.ok(ms < BUDGET_MS, `${label} took ${ms.toFixed(0)} ms of CPU on ${html.length >> 10} KB`);
  });
}
