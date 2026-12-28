import type { ControlFile } from "../controls.ts";

export const control: ControlFile = ({ contract }) => ({
  id: "html-comment-regex-drops-bang-closer",
  plants: "an HTML comment closer regex under src/ matches --> without --!>, reopening CodeQL js/bad-tag-filter",
  gotcha: 144,
  mutations: [
    {
      file: "src/worker/lens-document.ts",
      find: "  comment: { head: /<!--/g, attrs: false, closer: lensFixedCloser(/-->|--!>/g) },\n",
      replace: "  comment: { head: /<!--/g, attrs: false, closer: lensFixedCloser(/-->/g) },\n",
    },
  ],
  run: contract("contract-codeql-guards"),
  expect: /matches --> without --!> \(gotcha 144\)/,
});
