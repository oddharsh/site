// ── a photo's card names the file its link opens ─────────────────────────────
// The name comes from the tile's data-full. A tile without one is named by its link, and
// that name kept the link's `?v=1`. A tile with neither opened a card with nothing in it.
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { browserJavaScript } from "../lib/browser-source.ts";
import { ROOT, assert, test } from "./contract-shared.ts";

/** Runs tooltip.ts as shipped against a page with no photos, and returns its card builder
 *  with the list of files it asked for. */
function cards() {
  const js = browserJavaScript(readFileSync(new URL("src/client/tooltip.ts", ROOT), "utf8"), "tooltip.ts")
    .replace(/^import .*"\/hoist\.js";$/m, "")
    .replace("export function start(", "function start(");
  const asked: string[] = [];
  let contentFor = (_tile: object): string => assert.fail("tooltip.ts never called createHoist");
  const page = {
    createHoist: (options: { contentFor: typeof contentFor }) => {
      contentFor = options.contentFor;
      return { active: () => null, show() {}, showAnchored() {} };
    },
    hoverCapable: () => true,
    ANCHOR_OK: false,
    window: { addEventListener() {} },
    document: { readyState: "loading", getElementById: () => ({}), querySelector: () => null },
    fetch: (url: string) => {
      asked.push(url);
      return new Promise(() => {});
    },
  };
  runInNewContext(`${js}\nstart();`, page);
  const tile = (link: string, dataset: Record<string, string>) => ({
    dataset,
    href: link,
    matches: (selector: string) => selector === ".photos a",
  });
  return { card: (link: string, dataset: Record<string, string> = {}) => contentFor(tile(link, dataset)), asked };
}

const nameIn = (card: string) => /<div class="header"><span>(.*?)<\/span>/.exec(card)?.[1];

test("a photo's card is named by its tile, or by its link without the query", () => {
  const { card, asked } = cards();
  assert.equal(nameIn(card("https://example.test/images/full/B%202.jxl?v=1", { full: "A1.jxl" })), "A1.jxl");
  assert.equal(nameIn(card("https://example.test/images/full/B%202.jxl?v=1")), "B 2.jxl");
  assert.equal(nameIn(card("https://example.test/images/full/C3.jpg#top")), "C3.jpg");
  assert.deepEqual(asked, ["/images/meta/A1.json?mv=8", "/images/meta/B%202.json?mv=8", "/images/meta/C3.json?mv=8"]);
});

test("an empty tile opens no card and asks for nothing", () => {
  const { card, asked } = cards();
  assert.equal(card(""), "");
  assert.deepEqual(asked, []);
});
