import type { ControlFile } from "../controls.ts";

export const control: ControlFile = ({ contract }) => ({
  id: "minify-pick-key-ignores-annotations",
  plants: "the pick key drops every comment, so adding a @__PURE__ annotation keeps a pick fresh while the engines drop the call",
  mutations: [{ file: "tools/lib/minify-picks.ts", find: "if (READ_COMMENT.test(text)) comments.push(", replace: "if (false) comments.push(" }],
  run: contract("contract-a-comment-edit-keeps-a-minify-pick-fresh"),
  expect: /a @__PURE__ annotation kept the pick fresh/,
});
