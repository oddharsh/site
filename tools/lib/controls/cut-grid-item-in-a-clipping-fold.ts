import type { ControlFile } from "../controls.ts";

// The case PR 1901 fixed on /garage/html-over-js: a grid item wider than its
// track, inside a content-visibility fold that clips it (gotcha 140). The expect runs from
// the first cut line to the summary, so a scroll failure beside it reads WRONG REASON.
export const control: ControlFile = (_kit) => ({
  id: "cut-grid-item-in-a-clipping-fold",
  plants: "three 160px links in a grid row grow past the phone inside a fold that clips them, so the document and the window's scroller keep their width",
  gotcha: 140,
  mutations: [
    {
      file: "src/pages/garage/tooltips.html",
      find: ".polaroid .slot {\n",
      replace: ".polaroid .slot {\n  min-width: 160px;\n",
    },
  ],
  run: ["bun", "tools/check-browser.ts", "--only", "/garage/tooltips", "--viewport", "phone"],
  expect: /FAIL {2}cut {4}\/garage\/tooltips {2}\d+px: a\.slot .* ends at \d+px and nothing scrolls to it\n(?:FAIL {2}cut .*\n)*browser:check: 1 pages/,
});
