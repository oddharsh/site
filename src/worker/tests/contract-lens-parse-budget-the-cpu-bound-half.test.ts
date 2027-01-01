// ── lens parse budget: the CPU-bound half ────────────────────────────────
import { assert, test } from "../../../tools/tests/contract-shared.ts";

test("the parse is capped, and a prefix parse says so instead of under-reporting", async () => {
  // lensText/lensMarkdown are regex chains costing ~32ms per MB (measured, node,
  // same V8). At the old 2MB fetch cap that is ~64ms of pure CPU — impossible on
  // the Workers free plan's 10ms ceiling and wasteful on paid. Capping the PARSE
  // bounds the worst case; the median page is nowhere near it and is untouched.
  const { LENS_PARSE_CAP, lensObservationSummary } = await import("../lens.ts");
  assert.ok(LENS_PARSE_CAP > 0 && LENS_PARSE_CAP <= 512 * 1024);

  // rawBytes must stay the TRUE size. We know it from the fetch even when we
  // decline to parse all of it, and reporting the prefix as the page's size
  // would be a plain lie about the thing being measured.
  const truncated = lensObservationSummary({
    anatomy: { rawBytes: 2_000_000, parsedBytes: 262_144, parseTruncated: true, wordCount: 400 },
  });
  assert.equal(truncated.bytes, 2_000_000, "bytes must report the whole document");
  assert.equal(truncated.parsedBytes, 262_144);
  assert.equal(truncated.parseTruncated, true);

  // An un-truncated scan reports no prefix and parsedBytes falls back to the size.
  const whole = lensObservationSummary({ anatomy: { rawBytes: 40_000, wordCount: 900 } });
  assert.equal(whole.parseTruncated, false);
  assert.equal(whole.parsedBytes, 40_000);
});

test("the parse cap is a deployment knob, not a code change", async () => {
  // "Move lens onto the free plan" should be a var flip. The floor keeps a
  // typo (LENS_PARSE_KB=1) from disabling parsing entirely.
  //
  // Asserted through lensParseCap rather than over lens.ts's source text, which
  // is what this test did until 2026-10-01: its floor regex matched only the
  // COMMENT quoting the old `||` bug, so it would have stayed green with the
  // floor deleted from the code. And the case that bug got wrong (unset reads
  // the 256 KB default, never the 8 KB floor) is the first assertion here.
  const { LENS_PARSE_CAP, lensParseCap } = await import("../lens.ts");
  const KB = 1024;
  assert.equal(lensParseCap(undefined), LENS_PARSE_CAP, "no env must read the default");
  assert.equal(lensParseCap({}), LENS_PARSE_CAP, "an unset var must read the default, not the 8 KB floor");
  assert.equal(lensParseCap({ LENS_PARSE_KB: "64" }), 64 * KB, "the free-plan flip");
  assert.equal(lensParseCap({ LENS_PARSE_KB: "1" }), 8 * KB, "a tiny override hits the floor");
  assert.equal(lensParseCap({ LENS_PARSE_KB: "0" }), LENS_PARSE_CAP, "zero means unset");
  assert.equal(lensParseCap({ LENS_PARSE_KB: "lots" }), LENS_PARSE_CAP, "a non-number means unset");
});

test("Lens shares body boundaries while preserving distinct text and Markdown rules", async () => {
  const { lensText, lensMarkdown } = await import("../lens.ts");
  const html = "<title>hidden</title><body><nav>menu</nav><p>A&nbsp;B &amp; C &#39; &#38;#x41; &amp;lt;</p></body>";
  assert.equal(lensText(html), "menu A B & C ' A &lt;");
  assert.equal(lensMarkdown(html, "https://example.com/"), "A B & C ' A &lt;");
});

test("Lens reads a page's title, preview card and links with their entities decoded", async () => {
  const { analyzeLensDocument } = await import("../lens-document.ts");
  const html =
    "<title>Bob&#39;s &lt;template&gt; &amp;amp; more</title>" +
    '<meta property="og:image" content="/card?w=1&amp;h=2"><meta name="description" content="A &amp; B">' +
    '<link rel="alternate" type="application/rss+xml" title="Bob&apos;s feed" href="/feed?a=1&amp;b=2">';
  const { structured } = await analyzeLensDocument(html, "https://example.com/", html.length);
  assert.equal(structured.title, "Bob's <template> &amp; more");
  assert.deepEqual(structured.og, { image: "/card?w=1&h=2" });
  assert.deepEqual(structured.meta, { description: "A & B" });
  assert.deepEqual(structured.relLinks, [
    { rel: "alternate", href: "https://example.com/feed?a=1&b=2", type: "application/rss+xml", title: "Bob's feed", hreflang: "" },
  ]);
});

test("Lens counts only the displayed text and caps the raw preview independently", async () => {
  const { lensTextPreview } = await import("../lens-document.ts");
  const raw = "x".repeat(80001);
  const plain = "one ".repeat(6000) + "hidden";
  const preview = lensTextPreview(raw, plain);
  assert.equal(preview.rawHtml.length, 80000);
  assert.equal(preview.text, plain.slice(0, 24000));
  assert.equal(preview.wordCount, 6000);
  assert.equal(lensTextPreview("", "").wordCount, 0);
});
