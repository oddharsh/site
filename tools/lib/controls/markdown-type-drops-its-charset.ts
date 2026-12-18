import type { ControlFile } from "../controls.ts";

export const control: ControlFile = ({ contract }) => ({
  id: "markdown-type-drops-its-charset",
  plants: "the /*.md rule in _headers types Markdown as text/markdown, which local workerd fills in with a charset and production leaves without one",
  gotcha: 141,
  mutations: [{ file: "public/_headers", find: "/*.md\n  Content-Type: text/markdown; charset=utf-8\n", replace: "/*.md\n  Content-Type: text/markdown\n" }],
  run: contract("contract-static-text-assets-ship-their-q11-twin"),
  expect: /\(fail\) one _headers rule types every Markdown file, charset included/,
});
