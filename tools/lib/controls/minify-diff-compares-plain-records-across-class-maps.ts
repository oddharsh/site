import type { ControlFile } from "../controls.ts";

export const control: ControlFile = ({ contract }) => ({
  id: "minify-diff-compares-plain-records-across-class-maps",
  plants: "the page differential compares records of two picks made without --classes again, so every page reads as different at a renamed class",
  gotcha: 123,
  mutations: [{ file: "tools/check-minify-diff.ts", find: "  if (trap !== null) throw new Error(`diff: ${trap}`);\n", replace: "" }],
  run: contract("contract-a-minify-diff-refuses-plain-records-across-class-maps"),
  expect: /diff compared plain records across class maps/,
});
