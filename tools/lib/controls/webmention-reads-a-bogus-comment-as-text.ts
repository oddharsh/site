import type { ControlFile } from "../controls.ts";

export const control: ControlFile = ({ contract }) => ({
  id: "webmention-reads-a-bogus-comment-as-text",
  plants: "documentContent reads <![CDATA[, <!x, <? and </3 outside a region as text, so an anchor inside a bogus comment is credited",
  mutations: [{ file: "src/worker/webmention.ts", find: "/<!--|<[!?]|<\\/(?![a-zA-Z])|", replace: "/<!--|" }],
  run: contract("contract-webmention-foreign-content"),
  expect: /9: a top-level <!\[CDATA\[ didn't open a bogus comment/,
});
