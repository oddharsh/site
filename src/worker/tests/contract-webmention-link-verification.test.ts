// ── webmention link verification ────────────────────────────────────
import { assert, test } from "../../../tools/tests/contract-shared.ts";
import { linkKind } from "../webmention.ts";

const target = "https://aadhar.sh/writing/in-flux";
const source = "https://mari.example/post";

// The verify step is the ONLY thing standing between "someone sent a POST" and
// "someone's page appears on my site", so what counts as a link is the whole
// anti-forgery property. The rows a reader without a parser got wrong are dated:
// matching strings against the raw source until 2026-08-07, and a scanner that
// skipped inert regions until 2026-12-27.
test("a link that is not really a link does not verify a mention", async () => {
  // CREDITED until 2026-08-07. Markup the author removed, code, an inert template, and a
  // form field's value are not links, and each one let a stranger claim a
  // mention with markup that never renders.
  const notLinks = {
    "an HTML comment": `<p>hi</p><!-- <a href="${target}">x</a> -->`,
    "a commented-out draft": `<!--\n<a href="${target}">old draft</a>\n-->`,
    "a script body": `<script>var s = '<a href="${target}">x</a>';</script>`,
    "a textarea value": `<textarea><a href="${target}">x</a></textarea>`,
    "a template": `<template><a href="${target}">x</a></template>`,
    "an unterminated comment": `<!-- <a href="${target}">x</a>`,
    // Credited until 2026-12-27.
    "a tag quoted in an attribute": `<p title='<a href="${target}">x</a>'>hi</p>`,
    "an href quoted in an attribute": `<a title='href="${target}"'>x</a>`,
  };
  for (const [what, html] of Object.entries(notLinks)) {
    assert.equal(await linkKind(html, target, source), null, `${what} must not verify a mention`);
  }

  // The first two were REFUSED until 2026-08-07, and all are HTML a real page writes.
  const realLinks = {
    "protocol-relative": `<a href="//aadhar.sh/writing/in-flux">x</a>`,
    "an uppercase host": `<a href="https://AADHAR.SH/writing/in-flux">x</a>`,
    "a tracking query": `<a href="https://aadhar.sh/writing/in-flux?utm_source=rss">x</a>`,
    "a fragment": `<a href="https://aadhar.sh/writing/in-flux#notes">x</a>`,
    "a trailing slash": `<a href="https://aadhar.sh/writing/in-flux/">x</a>`,
    "single quotes": `<a href='https://aadhar.sh/writing/in-flux'>x</a>`,
    "a link after a comment": `<!-- old --><a href="${target}">x</a>`,
    // Refused until 2026-12-27.
    "a > in an earlier attribute": `<a title="a > b" href="${target}">x</a>`,
    "a link drawn in an svg": `<svg><a href="${target}"><text y="9">x</text></a></svg>`,
  };
  for (const [what, html] of Object.entries(realLinks)) {
    assert.equal(await linkKind(html, target, source), "mention", `${what} is a real link and must verify`);
  }

  // Still refused, and must stay refused: naming a URL is not linking to it.
  assert.equal(await linkKind(`<p>I read https://aadhar.sh/writing/in-flux today</p>`, target, source), null);
  assert.equal(await linkKind(`<a href="https://aadhar.sh/writing/other">x</a>`, target, source), null);
  assert.equal(await linkKind(`<a href="https://aadhar.sh.evil.example/writing/in-flux">x</a>`, target, source), null, "a lookalike host must not verify");
});

test("a link's kind is the class on it or on the h-cite around it, never on its neighbour", async () => {
  const kinds = {
    reply: `<div class="u-in-reply-to h-cite"><a class="u-url" href="${target}">x</a></div>`,
    like: `<a href="${target}">x</a> <a class="u-like-of" href="${target}"></a>`,
    repost: `<a class="u-repost-of" href="${target}">x</a>`,
    bookmark: `<a class="u-bookmark-of" href="${target}">x</a>`,
    mention: `<a class="u-in-reply-to" href="https://b.example/post">theirs</a> <a href="${target}">mine</a>`,
  };
  for (const [kind, html] of Object.entries(kinds)) assert.equal(await linkKind(html, target, source), kind, html);
});
