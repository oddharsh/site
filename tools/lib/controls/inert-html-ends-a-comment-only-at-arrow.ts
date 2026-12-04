import type { ControlFile } from "../controls.ts";

export const control: ControlFile = ({ contract }) => ({
  id: "inert-html-ends-a-comment-only-at-arrow",
  plants: "a comment inside a template or svg ends only at -->, so <!--> swallows a raw-text opener and a forged </template> ends the region",
  mutations: [
    { file: "src/worker/lib/inert-html.ts", find: "i = commentEnd(s, lt);", replace: 'i = ((c) => (c === -1 ? -1 : c + 3))(s.indexOf("-->", lt + 4));' },
  ],
  run: contract("contract-webmention-foreign-content"),
  expect: /1: <!--> in a template ran on to -->/,
});
