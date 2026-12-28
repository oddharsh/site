// ── every reader ends a <script> where the tokenizer ends it ───────────────
// Five readers here find where a raw-text element ends without a parser, and
// three fixes landed one reader at a time: contentOf and lensMarkdown in
// cbeff714 (2026-08-13, `</script bar>` is a close), the shared closeTagSource
// in 25e49106 (2026-08-24), and pageLoads in 91fc3551 (2026-11-30), which read
// `</script >` as more script and counted an /a/ path in the prose after it as
// an import. contract-raw-text-end-tags pins 4 close shapes on 2 readers; this
// generates the shapes, the case, and decoys inside the body, and runs every
// reader on the same document, so a reader that drifts from the rest fails here.
//
// contentOf and lensMarkdown closed on `</script\b[^>]*>` until 2026-12-01, so
// `</script-x>`, which the tokenizer reads as a different element, ended their
// script early; every reader now gets the same decoys. webmention.ts's documentContent is left out entirely: its inert-region
// strip closes only on `</script\s*>`, which is the safe direction for its job.
import { assert, test } from "../../../tools/tests/contract-shared.ts";
import { rng } from "../../../tools/lib/sim-world.ts";
import { stripRawText } from "../../../tools/lib/html-raw-text.ts";
import { readDocument } from "../../../tools/lib/html-to-md.ts";
import { pageLoads } from "../../../tools/lib/user-bytes.ts";
import { lensMarkdown } from "../lens.ts";
import { contentOf } from "../webmention-send.ts";
import { wordCount } from "../representation.ts";
import { excerptAround } from "../webmention.ts";
import { httpWords } from "../../../tools/check-agent.ts";

type Rng = ReturnType<typeof rng>;
const flipCase = (r: Rng, s: string) =>
  s
    .split("")
    .map((c) => (r.int(0, 1) ? c.toUpperCase() : c))
    .join("");

// After `</script`, the tokenizer ends the element at whitespace, a solidus or
// the bracket, then skips to the next `>`.
const CLOSE_TAILS = [">", " >", "\t\n bar>", "/>", " x=1>", "\f>", "\n>", '  type="x" >'];
// Not a close: a longer name, or `</` not followed by the name.
const LETTER_DECOYS = ["</scriptfoo>", "</scripts>", "< /script>", "</ script>", "<\\/script>"];
const NAME_DECOYS = ["</script-x>", "</script_y>", "</script\u00a0x>"];

// A custom element whose name starts with "script" is ordinary rendered markup,
// so the text after it must survive too (VIS3). Chosen by case number, not by
// the generator, so adding it moved no other case.
const CUSTOM = '<script-x data-a="1">custom</script-x><p>Between VIS3</p>';

function page(r: Rng, decoys: readonly string[], custom = false) {
  const close = "</" + flipCase(r, "script") + r.pick(CLOSE_TAILS);
  const body = ["SECRET1", r.pick(decoys), "SECRET2", '"/a/sec.deadbeef.js"', r.pick(decoys), "SECRET3"].join(" ");
  const open = r.pick(["<script>", '<script type="module">', "<SCRIPT>"]);
  const element = open + body + close;
  const html =
    "<p>Before VIS0</p>" +
    (custom ? CUSTOM : "") +
    element +
    "<p>After VIS1 /a/prose.0123abcd.js</p>" +
    r.pick(["<script>tail()</script>", "<script>t()</script >", ""]) +
    "<p>End VIS2</p>";
  // The same page with the script cut out by construction, the way every reader
  // replaces a region: with one space.
  const without = html.replace(element, () => " ");
  return { html, without, close, visible: custom ? ["VIS0", "VIS1", "VIS2", "VIS3"] : ["VIS0", "VIS1", "VIS2"] };
}

const shows = (out: string, label: string, visible: string[]) => {
  assert.doesNotMatch(out, /SECRET/, `${label}: a script body leaked`);
  for (const v of visible) assert.match(out, new RegExp(v), `${label}: lost ${v}`);
};

test("the closeTagSource readers agree with the tokenizer on every close and decoy", () => {
  const seed = 0x91fc3551;
  const r = rng(seed);
  for (let n = 0; n < 1500; n++) {
    const { html, close, visible } = page(r, [...LETTER_DECOYS, ...NAME_DECOYS], n % 3 === 1);
    const label = `seed ${seed}, case ${n}, close ${JSON.stringify(close)}`;
    shows(stripRawText(html, "script"), `${label}, stripRawText`, visible);
    for (const format of ["markdown", "text"] as const)
      shows(readDocument(`<body><main>${html}</main></body>`, { format }).body, `${label}, readDocument ${format}`, visible);
    assert.deepEqual(
      pageLoads(html).map((l) => l.url),
      ["/a/sec.deadbeef.js"],
      `${label}, pageLoads`,
    );
  }
});

test("contentOf and lensMarkdown agree with the tokenizer on every close", () => {
  const seed = 0xcbeff714;
  const r = rng(seed);
  for (let n = 0; n < 1500; n++) {
    const { html, close, visible } = page(r, [...LETTER_DECOYS, ...NAME_DECOYS], n % 3 === 1);
    const label = `seed ${seed}, case ${n}, close ${JSON.stringify(close)}`;
    shows(contentOf(html), `${label}, contentOf`, visible);
    shows(lensMarkdown(html, "https://example.com/"), `${label}, lensMarkdown`, visible);
  }
});

// Three readers that count or quote a page: the oracle is the same reader on
// the page with its script cut out. They closed on `</script\b[^>]*>` until
// 2026-12-03, which ends at `</script-x>` and opens at `<script-x>`.
test("wordCount, httpWords and excerptAround read a page as if its script were gone", () => {
  const seed = 0x5c7e;
  const r = rng(seed);
  for (let n = 0; n < 1500; n++) {
    const { html, without, close } = page(r, [...LETTER_DECOYS, ...NAME_DECOYS], n % 3 === 1);
    const label = `seed ${seed}, case ${n}, close ${JSON.stringify(close)}`;
    assert.equal(wordCount(html), wordCount(without), `${label}, wordCount`);
    assert.equal(httpWords(html), httpWords(without), `${label}, httpWords`);
    assert.equal(excerptAround(html, "https://aadhar.sh/x"), excerptAround(without, "https://aadhar.sh/x"), `${label}, excerptAround`);
  }
});

test("the inputs each fix was written for", () => {
  // 91fc3551: a spaced close ran the script on to the next `</script>`.
  assert.deepEqual(
    pageLoads('<script>import("/a/x.0123abcd.js")</script ><p>/a/prose.89abcdef.js</p><script>y()</script>').map((l) => l.url),
    ["/a/x.0123abcd.js"],
  );
  // cbeff714: an end tag carries attributes.
  assert.equal(contentOf("<p>a</p><script>LEAK</script bar><p>b</p>").replace(/\s+/g, " "), "<p>a</p> <p>b</p>");
  assert.doesNotMatch(lensMarkdown("<p>a</p><script>LEAK</script bar><p>b</p>", "https://example.com/"), /LEAK/);
});
