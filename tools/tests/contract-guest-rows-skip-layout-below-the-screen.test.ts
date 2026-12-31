// ── Guest rows skip layout below the screen (serendipity/serendipity.ts .att) ──
// The largest live event lists 1,937 guests, and every row was laid out on load.
// Only Chromium skips them: WebKit and Firefox drop a skipped row's text from the
// accessibility tree, so the rule has to stay inside its @supports gate. The first
// screen of rows stays out of it, because a skipped row paints at its stand-in size
// first (gotcha 103).
import { assert, test } from "./contract-shared.ts";
import { attendeeRow, avatar, renderMcpInfoPage } from "../../serendipity/serendipity.ts";

test("only Chromium skips guest rows, and only past the first screen", async () => {
  const css = await renderMcpInfoPage().text();
  const rules = [...css.matchAll(/^.*contain-intrinsic-size.*$/gm)].map(([line]) => line.trim()).filter((line) => line.includes(".att"));
  assert.deepEqual(rules, [
    "@supports (-webkit-app-region:drag){.att:nth-child(n+25){content-visibility:auto;contain-intrinsic-size:auto 30px}.att:nth-child(n+25):has(.sub){contain-intrinsic-size:auto 34.5px}}",
  ]);
  assert.equal(/;height:(\d+px);/.exec(avatar("Ada Lovelace"))?.[1], "30px", "the shorter stand-in is the avatar's height");
});

test("a guest row has no whitespace between its tags, which Chrome would expose as blank text", () => {
  const row = attendeeRow({ name: "Ada Lovelace", bio_short: "Analyst", website: "https://example.com", times_seen: 2 });
  assert.match(row, /<div class="sub">Analyst<\/div><\/div><div class="soc"><a /);
  assert.doesNotMatch(row, />\s+<(?!span class="count")/);
});
