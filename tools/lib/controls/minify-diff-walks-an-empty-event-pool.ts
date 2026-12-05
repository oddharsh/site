import type { ControlFile } from "../controls.ts";

export const control: ControlFile = (_kit) => ({
  id: "minify-diff-walks-an-empty-event-pool",
  plants: "the page differential boots serendipity with no events again, so a planted bug in its week filter ships unseen",
  // serendipity:3 flips the week chip's `===` (`l===\`week\``); before the
  // seed, all 4 of serendipity's mutants were missed because events.html
  // answered 503 and the filter had no cards. About 2 minutes: an oxc build
  // and 5 one-page records.
  mutations: [{ file: "tools/check-minify-diff.ts", find: "    await seedSerendipity(await server.getWorker<SeedEnv>().getEnv());\n", replace: "" }],
  run: ["node", "tools/check-minify-diff.ts", "catch", "serendipity:3", "--only", "/serendipity", "--build"],
  expect: /catch: missed serendipity:3 on \/serendipity/,
});
