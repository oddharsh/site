import type { ControlFile } from "../controls.ts";

export const control: ControlFile = ({ contract }) => ({
  id: "lens-markdown-opens-a-skip-at-a-longer-name",
  plants: "lens Markdown opens a skipped element at <navx>, so visible text after it goes missing",
  mutations: [{ file: "src/worker/lens-document.ts", find: "|aside)(?=[\\t\\n\\f\\r />])/gi,", replace: "|aside)\\b/gi," }],
  run: contract("contract-raw-text-ends-agree-across-readers"),
  expect: /seed 3421501204, case 1, .*lensMarkdown: lost VIS3/,
});
