// ── a Markdown twin never links a scheme that executes ──────────────────────
// 3531a06b (2026-08-23): readDocument dropped an href only when it began with
// the exact bytes `javascript:`, so `data:text/html`, `vbscript:`,
// `JavaScript:` and a tab-prefixed `data:` all reached a twin as a followable
// citation. A browser strips leading C0 controls and space and reads the
// scheme case-insensitively; this generates hrefs in those spellings, with
// some characters written as numeric references, and asserts the twin keeps
// the link text and drops the link.
//
// Two more spellings a browser runs emitted a link until 2026-12-01, and the
// second test generates them: a tab, newline or CR inside the scheme
// (`java\tscript:`, which the URL parser deletes), and a colon or tab written
// as a named reference (`javascript&colon;x`, `java&Tab;script:`), which
// decodeEntities left encoded for a Markdown renderer to decode later.
import { assert, test } from "./contract-shared.ts";
import { rng } from "../lib/sim-world.ts";
import { readDocument } from "../lib/html-to-md.ts";

type Rng = ReturnType<typeof rng>;
const UNSAFE = ["javascript:alert(1)", "data:text/html,<b>x</b>", "vbscript:msgbox(1)"];
const SAFE = ["https://example.com/a", "mailto:a@example.com", "/writing/in-flux", "notes/b.html", "http://example.org/?q=javascript:1"];
// Leading characters a browser skips: C0 controls and space. NUL is out,
// because the HTML tokenizer turns it into U+FFFD before a URL parser sees it.
const PREFIX = ["\t", "\n", "\f", "\r", " ", "\x01", "\x08", "\x1f"];

// Write some characters as &#N; or &#xH;, which the tokenizer decodes in an
// attribute value before the URL parser reads it.
function encode(r: Rng, s: string) {
  return s
    .split("")
    .map((c) => {
      const code = c.codePointAt(0) ?? 0;
      if (c === "&" || c === '"' || c === "<" || c === ">") return `&#${code};`;
      switch (r.int(0, 5)) {
        case 0:
          return `&#${code};`;
        case 1:
          return `&#x${code.toString(16)};`;
        default:
          return c;
      }
    })
    .join("");
}

test("no spelling of an executing scheme survives into a twin as a link", () => {
  const seed = 0x3531a06b;
  const r = rng(seed);
  for (let n = 0; n < 3000; n++) {
    const unsafe = r.int(0, 1) === 1;
    let href = r.pick(unsafe ? UNSAFE : SAFE);
    if (unsafe) {
      const colon = href.indexOf(":");
      const scheme = href
        .slice(0, colon)
        .split("")
        .map((c) => (r.int(0, 1) ? c.toUpperCase() : c))
        .join("");
      let prefix = "";
      for (let k = r.int(0, 3); k > 0; k--) prefix += r.pick(PREFIX);
      href = prefix + scheme + href.slice(colon);
    }
    const html = `<body><main><p>see <a href="${encode(r, href)}">LINKTEXT</a> here</p></main></body>`;
    for (const format of ["markdown", "text"] as const) {
      const body = readDocument(html, { format }).body;
      const label = `seed ${seed}, case ${n}, ${format}: ${JSON.stringify(href)}`;
      assert.match(body, /LINKTEXT/, label);
      if (format === "markdown") assert.equal(body.includes("[LINKTEXT]("), !unsafe, label);
      if (unsafe) assert.doesNotMatch(body, /(?:javascript|data|vbscript):/i, label);
    }
  }
});

test("the spellings 3531a06b found", () => {
  for (const href of ["data:text/html,x", "vbscript:x", "JavaScript:alert(1)", "\tdata:text/html,x"]) {
    assert.equal(readDocument(`<body><main><p><a href="${href}">t</a></p></main></body>`).body.trim(), "t", JSON.stringify(href));
  }
  assert.equal(readDocument('<body><main><p><a href="https://example.com/">t</a></p></main></body>').body.trim(), "[t](https://example.com/)");
});

// A tab, newline or CR the URL parser deletes, and the named references for
// them and for the colon, at any point in the scheme.
const INSIDE = ["\t", "\n", "\r", "&Tab;", "&NewLine;"];
const COLON = [":", "&colon;", "&#58;", "&#x3a;"];

test("a scheme split by a deleted character or a named colon is still refused", () => {
  const seed = 0x7ab;
  const r = rng(seed);
  for (let n = 0; n < 3000; n++) {
    const href = r.pick(UNSAFE);
    const colon = href.indexOf(":");
    const letters = href.slice(0, colon).split("");
    const gap = r.int(1, letters.length - 1);
    let scheme = letters[0];
    for (let i = 1; i < letters.length; i++) scheme += (i === gap || r.int(0, 3) === 0 ? r.pick(INSIDE) : "") + letters[i];
    const attr = scheme + r.pick(COLON) + encode(r, href.slice(colon + 1));
    const html = `<body><main><p>see <a href="${attr}">LINKTEXT</a> here</p></main></body>`;
    const body = readDocument(html, { format: "markdown" }).body;
    const label = `seed ${seed}, case ${n}: ${JSON.stringify(attr)}`;
    assert.match(body, /LINKTEXT/, label);
    assert.equal(body.includes("[LINKTEXT]("), false, label);
  }
  assert.ok(readDocument('<body><main><a href="https://example.com/a&colon;b">ok</a></main></body>').body.includes("[ok](https://example.com/a:b)"));
  // A browser deletes a tab or newline in a URL, and a Markdown destination
  // can't hold one, so the twin drops it too.
  for (const ws of ["&Tab;", "&NewLine;", "\t", "\n"])
    assert.ok(readDocument(`<body><main><a href="https://example.com/a${ws}b">ok</a></main></body>`).body.includes("[ok](https://example.com/ab)"), ws);
  // The same through an anchor the page lays out as a box, which renders on the
  // block path (contract-twins-keep-css-boxes-apart).
  const boxed = (href: string) =>
    readDocument(`<head><style>.c{display:block}</style></head><body><main><a class="c" href="${href}"><span>ok</span></a></main></body>`).body;
  assert.ok(boxed("https://example.com/a&Tab;b").includes("[ok](https://example.com/ab)"), boxed("https://example.com/a&Tab;b"));
  assert.ok(!boxed("java&Tab;script:x").includes("[ok]("), boxed("java&Tab;script:x"));
});
