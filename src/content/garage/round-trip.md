---
title: "Can HTML -> Markdown be extended to HTML <-> Markdown?"
description: "As agents constitute larger portions of web traffic, generating markdown from HTML is useful for agents, but if agents come to grossly outnumber humans, wouldn't it be neat if HTML was generated from markdown to accommodate humans instead?"
path: "/garage/round-trip"
section: "garage"
kind: "content"
source: "https://aadhar.sh/garage/round-trip"
---

# Can HTML -\> Markdown be extended to HTML \<-\> Markdown?

Every page on this site has a [Markdown][markdown] twin for agents, listed in [llms.txt](https://aadhar.sh/llms.txt). When this check first ran on 2026-10-13, the build generated 46 twins from HTML with `html-to-md.ts` and served 13 hand-written twins from `src/content/md/`. Today the repo holds 50 HTML pages in `src/pages/`, 14 hand-written twins in `src/content/md/`, and this page's own Markdown source.

This page runs the conversion in reverse with a hand-rolled parser that rebuilds HTML from any twin, then feeds that HTML back into `html-to-md.ts`. On 2026-10-13, pairing that round-trip loop with a word-count check against the source HTML caught 5 bugs in `html-to-md.ts`, all fixed in [#1309](https://github.com/oddharsh/site/pull/1309).

## Take a page on the trip

Pick a page from the menu. Your browser [fetches][fetch-api] the served HTML and its Markdown twin, rebuilds the twin with [`md-to-html.js`](https://aadhar.sh/garage/md-to-html.src.js), and measures what came through.

## The fixed-point test

Each twin uses a small subset of Markdown: headings, paragraphs, lists, quotes, code fences, tables, links, images, and 3 emphasis styles. The parser also reconstructs definition lists and table-cell `<br>` breaks so those structures close the loop too. When `md-to-html.js` parses that subset and `html-to-md.ts` converts the result back, the output must equal the input twin.

That makes each twin a [fixed point][fixed-point] of the round trip that either converter can break. Before the fixes below, 42 of the 46 generated twins matched their input after 1 loop; now every generated twin in `src/pages/` matches byte for byte.

The hand-written twins in `src/content/md/` (13 then, 14 now) settle after 1 loop, with formatting changes only. `html-to-md.ts` turns autolinks like `<https://…>` into bracketed links, pads table dividers with spaces, and drops language labels like `json` from code fences. None of those hand-written twins lost a word.

## 5 converter bugs from the first run

The test suite runs 2 checks: the fixed-point check and a word-count check against the source HTML. Together they found 5 bugs in `html-to-md.ts` whose broken output looked like normal prose, so I missed them when spot-checking twins.

The fixed-point check failed on 4 twins, and 3 of those failures came from 1 bug. The escaper treated any text run starting like a list marker as a line start, even mid-sentence.

On `/garage/horizon` and `/lwe/fhe`, the escaper wrote `\+`, which Markdown parsers read back as a plus sign. On `/garage/octane`, it wrote `Next.js \16.`, and because Markdown parsers don't treat a backslash before a digit as an escape, readers saw the backslash. The 4th failure happened on `/garage/wire`, where a line break inside a table cell turned into 3 spaces.

The word-count check catches dropped text that the fixed-point check misses, because a twin without those words still passes the loop. `/garage/wire` and `/garage/workers` each lost a table caption (197 words on `/garage/wire`) because the table renderer looped over rows and skipped `<caption>`.

On `/garage/iroh`, the converter dropped a text node holding only a space and wrote `QUIChole-punching`. That bug fused 33 word pairs across 17 pages. On `/lwe`, the heading came out as `**Learning With Errors**explaining` because the heading code didn't check CSS that renders the tagline as a block.

The fixed-point check also caught a regression in my first patch for the dropped space. Keeping the space made the homepage twin read `2026  · You` where an HTML comment split 2 runs of whitespace, and the check failed before that patch shipped.

## Markup the converter drops

Across the 46 generated pages from that 2026-10-13 run, the served HTML totaled 2.6 MB, the Markdown twins totaled 746 KB, and the rebuilt HTML totaled 836 KB. The missing bytes came from interactive and styling markup: 198 scripts, 358 buttons, 68 form controls, 21 [canvases][canvas-api], and 57 style blocks.

`html-to-md.ts` strips those elements on purpose. A button label without its click behavior looks like a factual claim to an agent reading the twin.

Compared against each page's visible text in that run, the rebuilt HTML kept every word token on 44 of the 46 pages. The remaining 2 pages differed only on superscript markup: `2^n` appeared 3 times on `/lwe/dac`, and `2^256` appeared once on `/lwe/lean`. Inserting `^` splits the original `2n` and `2256` word tokens.

`md-to-html.js` can't convert 2 inline marks back to HTML tags. A [superscript][superscript] becomes `^2` and a subscript becomes `_2`. Because neither form has a closing delimiter, `md-to-html.js` can't tell them from a caret or underscore in prose, so it leaves both as plain text.

## How this page renders from its twin

Everything above came from 1 Markdown file (`src/content/garage/round-trip.md`), written directly in the canonical subset so it already equals its round-trip output with 0 formatting changes. The HTML your browser loaded at this URL holds only the window chrome, the demo's page picker, a no-script fallback link, the quiz, and the scripts.

Your browser fetched [/garage/round-trip.md](https://aadhar.sh/garage/round-trip.md), the same file that an agent receives for this address via [content negotiation][content-negotiation], and ran `md-to-html.js` to build the page on load. Each dotted glossary term is a reference link at the bottom of that file. `md-to-html.js` turns each one into the same link tag that hand-written pages use.

Because the twin is the source, there's no generated copy to drift out of sync. A contract test converts the rendered HTML back through `html-to-md.ts` and checks that the output equals `/garage/round-trip.md`.

[markdown]: https://commonmark.org/ "A plain-text writing format where # starts a heading, two asterisks make text bold and [text](url) makes a link. CommonMark is its precise specification."
[fetch-api]: https://developer.mozilla.org/en-US/docs/Web/API/Fetch_API "The browser's JavaScript function for requesting a URL from a script and reading the reply."
[fixed-point]: https://en.wikipedia.org/wiki/Fixed_point_(mathematics) "A value a function hands back unchanged. A twin that converts to HTML and back to the same bytes is a fixed point of the round trip."
[canvas-api]: https://developer.mozilla.org/en-US/docs/Web/API/Canvas_API "The browser's drawing surface for scripts. Its drawImage call can copy an image onto it at a new size."
[superscript]: https://developer.mozilla.org/en-US/docs/Web/HTML/Reference/Elements/sup "Text set slightly above the line in smaller type, like the 2 in x squared. HTML marks it with the sup element."
[content-negotiation]: https://developer.mozilla.org/en-US/docs/Web/HTTP/Guides/Content_negotiation "The HTTP mechanism where one URL can answer in different formats, such as HTML or Markdown, depending on what the client says it accepts."
