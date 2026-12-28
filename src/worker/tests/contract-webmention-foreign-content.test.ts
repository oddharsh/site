// ── a link inside <template>, <svg> or <math> stays uncredited, and one after them counts ──
// A blind review of lib/inert-html.ts against parse5 8.0.1 (2026-12-03) found
// eight ways a region ended at the wrong place. Each literal case below is one
// of its inputs, and each message names the rule that decides it:
//   1. <!--> and <!---> end a comment at once, and --!> ends one
//   2. svg and math inside a <template> parse as foreign content
//   3. foreignObject, desc and title parse their children as HTML
//   4. a breakout tag (<p>, <font color>, </p>) pops back out of svg
//   5. rule 1 again, for a comment outside any region
//   8. <math> is a region too, so its <style> holds markup
//   9. any other <!, a <?, or </ without a letter opens a bogus comment
//      (a parse5 differential found this one on 2026-12-04, after the review)
// (6 and 7, the openers, are in contract-webmention-a-link-is-only-a-rendered-link.)
// The generated test composes the same shapes; its truth comes from how each
// shape was built.
import { assert, test } from "../../../tools/tests/contract-shared.ts";
import { rng } from "../../../tools/lib/sim-world.ts";
import { linksTo } from "../webmention.ts";

const target = "https://aadhar.sh/writing/in-flux";
const source = "https://mari.example/notes/post";
const link = (text: string) => `<a href="${target}">${text}</a>`;
const credits = (html: string) => linksTo(html, target, source);

test("1: an empty comment inside a template or svg ends at once, and --!> ends one", () => {
  assert.equal(credits(`<template><!--><style>--></template>${link("fake")}</style></template>`), false, "1: <!--> in a template ran on to -->");
  assert.equal(
    credits(`<template><!-- a --!><style> --> </template>${link("fake")}</style></template>`),
    false,
    "1: --!> in a template didn't end the comment",
  );
  assert.equal(credits(`<svg><!--><![CDATA[ --> </svg>${link("fake")} ]]></svg>`), false, "1: <!--> in an svg ran on to -->");
  assert.equal(credits(`<template><!--></template>${link("real")}`), true, "1: <!--> in a template swallowed its close");
  assert.equal(credits(`<svg><!---></svg>${link("real")}`), true, "1: <!---> in an svg swallowed its close");
});

test("2: svg and math inside a template are foreign content", () => {
  assert.equal(
    credits(`<template><svg><![CDATA[ > </template> ${link("fake")} ]]></svg></template>`),
    false,
    "2: CDATA in a template's svg read as a bogus comment",
  );
  assert.equal(
    credits(`<template><svg><style><!-- </style></template>${link("fake")} --></style></svg></template>`),
    false,
    "2: <style> in a template's svg read as raw text",
  );
  assert.equal(credits(`<template><svg><style></template><p>${link("real")}</p><!-- </style> -->`), true, "2: </template> in a template's svg didn't close it");
});

test("3: an svg integration point parses its children as HTML", () => {
  assert.equal(credits(`<svg><foreignObject><style></svg>${link("fake")}</style></foreignObject></svg>`), false, "3: <style> in foreignObject wasn't raw text");
  assert.equal(credits(`<svg><desc><textarea></svg>${link("fake")}</textarea></desc></svg>`), false, "3: <textarea> in desc wasn't raw text");
  assert.equal(credits(`<svg><title><script></svg>${link("fake")}</script></title></svg>`), false, "3: <script> in an svg title wasn't script");
});

test("4: a breakout tag ends an svg, and what follows renders", () => {
  assert.equal(credits(`<svg><p>${link("real")}</p></svg>`), true, "4: <p> didn't break out of svg");
  assert.equal(credits(`<svg><font color=red>${link("real")}</font></svg>`), true, "4: <font color> didn't break out of svg");
  assert.equal(credits(`<svg></p>${link("real")}`), true, "4: </p> didn't break out of svg");
  assert.equal(credits(`<svg><foreignObject></p></foreignObject></svg>${link("real")}`), true, "4: </p> under foreignObject stays inside the svg");
  assert.equal(credits(`<svg><font>${link("fake")}</font></svg>`), false, "4: <font> without color, face or size broke out of svg");
  assert.equal(credits(`<svg><p><textarea></svg>${link("fake")}</textarea>`), false, "4: a broken-out <textarea> wasn't raw text");
});

test("5: a comment outside any region ends where the tokenizer ends it", () => {
  assert.equal(credits(`<p><!--><script>-->${link("fake")}</script>`), false, "5: <!--> ran on to -->");
  assert.equal(credits(`<p><!--->x${link("real")}`), true, "5: <!---> ran on past its close");
  assert.equal(credits(`<p><!-- a --!>${link("real")}`), true, "5: --!> didn't end the comment");
});

test("8: math is a region, and its <style> holds markup", () => {
  assert.equal(credits(`<math><style><!--</style>${link("fake")}--></style></math>`), false, "8: <style> in math read as raw text");
  assert.equal(credits(`<math><mi>x</mi></math><p>${link("real")}</p>`), true, "8: a closed math swallowed what follows");
  assert.equal(credits(`<math/>${link("real")}`), true, "8: <math/> didn't end itself");
});

test("9: a bogus comment outside any region hides what's in it", () => {
  // Outside foreign content, any `<!` that isn't `<!--`, a `<?`, and a `</`
  // without a letter after it open a bogus comment that ends at the next `>`.
  assert.equal(credits(`<p><![CDATA[${link("fake")}`), false, "9: a top-level <![CDATA[ didn't open a bogus comment");
  assert.equal(credits(`<p><!x ${link("fake")}`), false, "9: <!x didn't open a bogus comment");
  assert.equal(credits(`<p><!DOCTYPE x ${link("fake")}`), false, "9: a stray <!DOCTYPE didn't end at its >");
  assert.equal(credits(`<p><?php ${link("fake")}`), false, "9: <? didn't open a bogus comment");
  assert.equal(credits(`<p></3 ${link("fake")}`), false, "9: </ without a letter didn't open a bogus comment");
  assert.equal(credits(`<p><![CDATA[ x ]]>${link("real")}`), true, "9: a bogus comment ran past its >");
  assert.equal(credits(`<p><?x?></>${link("real")}`), true, "9: <?x?> or </> swallowed what follows");
  assert.equal(credits(`<p>a < b, a <! b</p>${link("real")}`), true, "9: <! in prose ran past its >");
});

test("an unmatched end tag inside svg that could close an outer element ends the read late, never early", () => {
  // </div> closes the outer div and the svg with it, so the </svg> below is
  // style text; the scan can't see the div, so it reads to the end.
  assert.equal(
    credits(`<div><svg></div><style></svg>${link("fake")}</style>`),
    false,
    "an end tag the svg never opened was ignored, though it could close an outer element",
  );
  // A stray </g> closes nothing outside an svg, so the svg still ends at </svg>.
  assert.equal(credits(`<svg></g></svg>${link("real")}`), true, "a stray </g> ended the read");
});

// Shapes whose verdict is known from how they're built. A region holds an
// anchor no browser renders, behind a decoy that looks like its close; a
// visible shape ends its region early, or never opens one, and then renders
// the anchor.
const REGIONS: [string, string[], string][] = [
  [
    "<template>",
    [
      "<!--><style>--></template></style>",
      "<!-- a --!><style> --> </template></style>",
      "<svg><![CDATA[ </template> ]]></svg>",
      "<svg><style><!-- </template> --></style></svg>",
      "<svg><foreignObject><textarea></template></textarea></foreignObject></svg>",
    ],
    "</template>",
  ],
  [
    "<svg>",
    [
      "<!--><![CDATA[ --> </svg> ]]>",
      "<foreignObject><style></svg></style></foreignObject>",
      "<desc><textarea></svg></textarea></desc>",
      "<title><script></svg></script></title>",
      "<font><g></g></font>",
      "</g>",
    ],
    "</svg>",
  ],
  [
    "<math>",
    ["<style><!--</math>--></style>", "<mtext><xmp></math></xmp></mtext>", "<annotation-xml encoding=text/html><textarea></math></textarea></annotation-xml>"],
    "</math>",
  ],
];
const VISIBLE = [
  "<svg><p>",
  "<svg><font color=red>",
  "<svg></p>",
  "<p><!--->x",
  "<p><!-- a --!>",
  "<svg><!--></svg>",
  "<template><!--></template>",
  "<math/>",
  "<svg><g/></svg>",
];

test("linksTo credits exactly the anchors foreign content renders", () => {
  const seed = 0xf0e1;
  const r = rng(seed);
  for (let n = 0; n < 3000; n++) {
    const parts: string[] = [];
    let real = false;
    const count = r.int(1, 4);
    for (let k = 0; k < count; k++) {
      if (r.int(0, 2) === 0) {
        parts.push(r.pick(VISIBLE) + link("real"));
        real = true;
      } else {
        // A region left open swallows the rest of the page, so only the last may be.
        const [open, decoys, close] = r.pick(REGIONS);
        const unclosed = k === count - 1 && r.int(0, 3) === 0;
        parts.push(open + r.pick(decoys) + link("fake") + (unclosed ? "" : close));
      }
    }
    const html = `<article class="h-entry">${parts.join("\n")}</article>`;
    assert.equal(credits(html), real, `seed ${seed}, case ${n}:\n${html}`);
  }
});
