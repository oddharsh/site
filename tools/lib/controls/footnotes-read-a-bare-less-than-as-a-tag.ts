import type { ControlFile } from "../controls.ts";

export const control: ControlFile = ({ contract }) => ({
  id: "footnotes-read-a-bare-less-than-as-a-tag",
  plants: "footnote text strips `a < b` as if `< b` opened a tag",
  mutations: [{ file: "tools/lib/footnotes.ts", find: '.replace(/<(?=[a-zA-Z/!?])[^>]*>?/g, "")', replace: '.replace(/<[^>]*>?/g, "")' }],
  run: contract("contract-footnote-text-reads-like-the-tokenizer"),
  expect: /seed 251687397, case 0:/,
});
