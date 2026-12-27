import type { ControlFile } from "../controls.ts";

export const control: ControlFile = (_kit) => ({
  id: "minify-diff-walks-an-empty-event-pool",
  plants: "the page differential boots serendipity with no events again, so a planted bug in its week filter ships unseen",
  // This flips the week chip's `===`, named by its text because its number
  // moved when oxc-minify 0.164.0 reordered the file. Before the seed, all 4
  // of serendipity's mutants were missed because events.html answered 503 and
  // the filter had no cards. About 2 minutes: an oxc build and 5 one-page
  // records.
  mutations: [{ file: "tools/check-minify-diff.ts", find: "      await seedSerendipity(site);\n", replace: "" }],
  run: ["bun", "tools/check-minify-diff.ts", "catch", "serendipity:===`week`?", "--only", "/serendipity", "--build"],
  expect: /catch: missed serendipity:===`week`\? on \/serendipity/,
});
