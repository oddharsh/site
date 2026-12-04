import type { ControlFile } from "../controls.ts";

export const control: ControlFile = ({ contract }) => ({
  id: "footnotes-keep-an-unclosed-tag-as-text",
  plants: "footnote text keeps a tag cut off at end of input as visible text",
  mutations: [{ file: "tools/lib/footnotes.ts", find: '.replace(/<(?=[a-zA-Z/!?])[^>]*>?/g, "")', replace: '.replace(/<(?=[a-zA-Z/!?])[^>]*>/g, "")' }],
  run: contract("contract-footnote-text-reads-like-the-tokenizer"),
  expect: /seed 251687397, case 3:/,
});
