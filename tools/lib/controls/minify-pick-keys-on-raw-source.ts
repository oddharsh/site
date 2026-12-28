import type { ControlFile } from "../controls.ts";

export const control: ControlFile = ({ contract }) => ({
  id: "minify-pick-keys-on-raw-source",
  plants: "a pick is keyed on the source's bytes again, so a comment edit ships oxc's fallback and re-mints every /a/ URL",
  mutations: [{ file: "tools/lib/minify-picks.ts", find: "  return sourceDigest(tree);\n", replace: "  return sourceDigest(source);\n" }],
  run: contract("contract-a-comment-edit-keeps-a-minify-pick-fresh"),
  expect: /a comment line in an empty catch staled the pick/,
});
