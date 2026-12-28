import type { ControlFile } from "../controls.ts";

export const control: ControlFile = ({ contract }) => ({
  id: "word-count-ends-a-script-at-a-longer-name",
  plants: "wordCount ends a script at </script-x>, so the script body's words count toward the page",
  mutations: [{ file: "src/worker/representation.ts", find: "<\\/script(?=[\\t\\n\\f\\r />])[^>]*>/gi", replace: "<\\/script\\b[^>]*>/gi" }],
  run: contract("contract-raw-text-ends-agree-across-readers"),
  expect: /seed 23678, case 1, .*wordCount/,
});
