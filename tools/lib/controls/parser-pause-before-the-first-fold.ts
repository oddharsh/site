import type { ControlFile } from "../controls.ts";

export const control: ControlFile = ({ contract }) => ({
  id: "parser-pause-before-the-first-fold",
  plants: "the parser pause ignores a page's rel=expect first fold, so /garage's first paint waits for the pause's stylesheet",
  mutations: [{ file: "tools/lib/parser-pause.ts", find: " && (!afterFirstFold || b.afterFold)", replace: "" }],
  run: contract("contract-long-pages-pause-below-the-screen"),
  expect: /garage\/index\.html: the pause sits before the end of the first fold/,
});
