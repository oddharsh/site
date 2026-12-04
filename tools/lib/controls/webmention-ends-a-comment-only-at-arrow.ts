import type { ControlFile } from "../controls.ts";

export const control: ControlFile = ({ contract }) => ({
  id: "webmention-ends-a-comment-only-at-arrow",
  plants: "a top-level comment ends only at -->, so <!--> swallows a <script> opener and the script's text reads as a link",
  mutations: [{ file: "src/worker/webmention.ts", find: "commentEnd(s, m.index)", replace: '((c) => (c === -1 ? -1 : c + 3))(s.indexOf("-->", m.index + 4))' }],
  run: contract("contract-webmention-foreign-content"),
  expect: /5: <!--> ran on to -->/,
});
