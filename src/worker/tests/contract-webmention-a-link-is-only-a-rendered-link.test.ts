// ── a mention verifies on a rendered link to the target, and nothing else ──
// Until 2026-08-07 (b558b3f4) the check matched href strings against raw source,
// so a link in a comment, a <script>, a <template> or a <textarea> verified a
// mention, while a protocol-relative href or an uppercase host did not. The
// literal cases live in contract-webmention-link-verification. This generates
// the page around them: any inert region, holding any spelling of the target,
// beside or without a real anchor, and asserts the verdict is exactly "is
// there a real <a href> that resolves to the target".
//
// Inert regions close in every shape the tokenizer accepts, `</script bar>` and
// `</script/>` among them. A `>` inside a quoted attribute of the close is part
// of the close, so an anchor written there is never rendered and never credited.
import { assert, test } from "../../../tools/tests/contract-shared.ts";
import { rng } from "../../../tools/lib/sim-world.ts";
import { linkKind } from "../webmention.ts";

type Rng = ReturnType<typeof rng>;
const target = "https://aadhar.sh/writing/in-flux";
const source = "https://mari.example/notes/post";

// Hrefs a browser resolves to the target page, from `source`.
const TARGET_HREFS = [
  "https://aadhar.sh/writing/in-flux",
  "https://AADHAR.SH/writing/in-flux",
  "//aadhar.sh/writing/in-flux",
  "https://aadhar.sh/writing/in-flux/",
  "https://aadhar.sh/writing/in-flux?utm_source=feed",
  "https://aadhar.sh/writing/in-flux#second",
  "  https://aadhar.sh/writing/in-flux  ",
];
// Hrefs that are not the target, however close they look.
const OTHER_HREFS = [
  "https://aadhar.sh.evil.example/writing/in-flux",
  "https://aadhar.sh/writing/in-flux-2",
  "https://aadhar.sh/writing/IN-FLUX",
  "/writing/in-flux",
  "https://mari.example/writing/in-flux",
  "",
];
const INERT = ["script", "style", "template", "textarea", "noscript", "xmp", "iframe", "noembed", "noframes", "title"];

function anchor(r: Rng, href: string) {
  const quoted = r.pick([`"${href}"`, `'${href}'`, /\s/.test(href) || !href ? `"${href}"` : href]);
  const pre = r.pick(["", ' class="u-in-reply-to"', ' rel="nofollow"']);
  return `<a${pre} href${r.pick(["=", " = ", "="])}${quoted}>${r.pick(["this", "a post", "it"])}</a>`;
}

// Text a browser keeps inside the region although it looks like the close: a
// name the tokenizer doesn't end (NBSP, a longer name) and, where the region
// holds markup, a close inside a comment, a bogus comment, an attribute, a
// nested element or a nested script. Each one forged a mention through a scan
// that missed it (Codex review on #2005).
function decoy(r: Rng, tag: string) {
  const any = [`</${tag}\u00a0bar>`, `</${tag}x>`];
  const markup = [`<!-- </${tag} bar> -->`, `<g title="</${tag}>">`, `<!x </${tag}>`, `<${tag}></${tag}>`];
  const pool = tag === "template" ? [...any, ...markup, "<script></template></script>"] : tag === "script" ? [...any, "<!--<script></script>"] : any;
  const pick = r.pick(pool);
  return r.int(0, 1) ? pick : "";
}

// A region a browser never renders as a link, holding an anchor to the target.
function inert(r: Rng, closed: boolean) {
  const inner = anchor(r, r.pick(TARGET_HREFS));
  if (r.int(0, 2) === 0) return `<!-- draft: ${inner}${closed ? " -->" : ""}`;
  const tag = r.pick(INERT);
  const open = r.pick([`<${tag}>`, `<${tag.toUpperCase()} id="x">`]);
  return (
    open +
    decoy(r, tag) +
    inner +
    (closed
      ? r.pick([
          `</${tag}>`,
          `</${tag} >`,
          `</${tag} bar>`,
          `</${tag}/>`,
          `</${tag.toUpperCase()}\t\n>`,
          `</${tag} data='>${anchor(r, target)}'>`,
          `</${tag} title="a>b">`,
          `</${tag} foo">`,
        ])
      : "")
  );
}

test("linkKind credits exactly the pages that render a link to the target", async () => {
  const seed = 0xb558b3f4;
  const r = rng(seed);
  for (let n = 0; n < 3000; n++) {
    const real = r.int(0, 1) === 1;
    const parts = ["<p>Some prose naming https://aadhar.sh/writing/in-flux in passing.</p>"];
    for (let k = r.int(0, 3); k > 0; k--) parts.push(r.int(0, 1) ? inert(r, true) : `<p>${anchor(r, r.pick(OTHER_HREFS))}</p>`);
    if (real) parts.splice(r.int(0, parts.length), 0, `<p>Replying to ${anchor(r, r.pick(TARGET_HREFS))}.</p>`);
    // An unterminated region swallows the rest of the page, so it goes last.
    if (r.int(0, 3) === 0) parts.push(inert(r, false));
    const html = `<html><body><article class="h-entry">${parts.join("\n")}</article></body></html>`;
    assert.equal((await linkKind(html, target, source)) !== null, real, `seed ${seed}, case ${n}:\n${html}`);
  }
});
