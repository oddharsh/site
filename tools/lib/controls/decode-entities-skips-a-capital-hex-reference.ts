import type { ControlFile } from "../controls.ts";

export const control: ControlFile = ({ contract }) => ({
  id: "decode-entities-skips-a-capital-hex-reference",
  plants: "decodeEntities matches only a lowercase #x again, as before 3d7fb674, so &#XE9; stays encoded in a Markdown twin and an object name",
  mutations: [{ file: "tools/lib/html-to-md.ts", find: "/&(#[xX]?[0-9a-fA-F]+|", replace: "/&(#x?[0-9a-fA-F]+|" }],
  run: contract("contract-object-name-decodes-any-heading-once"),
  expect: /seed 3670999416, case 0: .*&#XE9;/,
});
