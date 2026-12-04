import type { ControlFile } from "../controls.ts";

export const control: ControlFile = ({ contract }) => ({
  id: "inert-html-reads-a-template-comment-as-markup",
  plants: "inertElementEnd reads a comment inside a template as markup, so a commented-out </template> ends it early",
  mutations: [{ file: "src/worker/lib/inert-html.ts", find: 'const close = s.indexOf("-->", lt + 4);', replace: "const close = lt + 1;" }],
  run: contract("contract-webmention-a-link-is-only-a-rendered-link"),
  expect: /seed 3042489332, case 143:/,
});
