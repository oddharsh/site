import type { ControlFile } from "../controls.ts";

export const control: ControlFile = ({ contract }) => ({
  id: "inert-html-ignores-an-outer-end-tag-in-svg",
  plants: "an end tag the svg never opened is ignored, though it may close an outer element and the svg with it",
  mutations: [{ file: "src/worker/lib/inert-html.ts", find: "if (k < 0 && outer(tag)) return -1;", replace: "" }],
  run: contract("contract-webmention-foreign-content"),
  expect: /an end tag the svg never opened was ignored/,
});
