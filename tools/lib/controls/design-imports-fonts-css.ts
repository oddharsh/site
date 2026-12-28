import type { ControlFile } from "../controls.ts";

export const control: ControlFile = ({ contract }) => ({
  id: "design-imports-fonts-css",
  plants: "design/styles.css imports tokens/fonts.css again, hiding the installed Bold and Italic faces",
  gotcha: 88,
  // Built, like the citation below: written out, the import would trip
  // the fonts check on the unplanted tree.
  mutations: [{ file: "design/styles.css", find: '@import "tokens/bevels.css";', replace: `@import "tokens/bevels.css";\n@import "tokens/${"fonts"}.css";` }],
  run: contract("contract-design-fonts-stay-unloaded"),
  expect: /@import of tokens\/fonts\.css/,
});
