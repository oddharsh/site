// ── Guest rows skip layout below the screen (serendipity/serendipity.ts .att) ──
// The largest live event lists 1,937 guests, and every row was laid out on load.
// A skipped row stands in at its real content height, or the list slides under a
// WebKit reader scrolling up. The first screen of rows stays out of it, because a
// skipped row paints at its stand-in size first (gotcha 103).
import { assert, test } from "./contract-shared.ts";
import { avatar, renderMcpInfoPage } from "../../serendipity/serendipity.ts";

test("guest rows past the first screen skip layout, at the height a row really has", async () => {
  const css = await renderMcpInfoPage().text();
  const rules = [...css.matchAll(/^ *(\.att[^{\n]*)\{([^}\n]*contain-intrinsic-size[^}\n]*)\}$/gm)].map(([, selector, body]) => [selector, body]);
  assert.deepEqual(rules, [
    [".att:nth-child(n+25)", "content-visibility:auto;contain-intrinsic-size:auto 30px"],
    [".att:nth-child(n+25):has(.sub)", "contain-intrinsic-size:auto 35px"],
  ]);
  assert.equal(/;height:(\d+px);/.exec(avatar("Ada Lovelace"))?.[1], "30px", "the shorter stand-in is the avatar's height");
});
