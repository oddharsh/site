import type { ControlFile } from "../controls.ts";

export const control: ControlFile = ({ contract }) => ({
  id: "minify-diff-counts-a-stray-console-line-in-one-mutant-record",
  plants: "the page differential stops masking a console line only one record of b has, so one record's stray 405 reads as a catch",
  mutations: [{ file: "tools/check-minify-diff.ts", find: " || again.some((rr) => norm(rr) !== norm(rb))", replace: "" }],
  run: contract("contract-a-minify-diff-needs-a-difference-to-repeat"),
  expect: /console: \[\] vs \["error Failed to load resource: the server responded with a status of 405 \(\)"\]/,
});
