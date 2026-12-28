import type { ControlFile } from "../controls.ts";

export const control: ControlFile = ({ contract }) => ({
  id: "webmention-credits-a-link-inside-an-iframe",
  plants: "documentContent never looks for <xmp>, <iframe>, <noembed>, <noframes>, <title> or <plaintext>, so a link written inside one verifies a mention",
  mutations: [{ file: "src/worker/webmention.ts", find: "|math|noscript|xmp|iframe|noembed|noframes|title|plaintext)(", replace: "|math|noscript)(" }],
  run: contract("contract-webmention-a-link-is-only-a-rendered-link"),
  expect: /seed 11532, case 1:/,
});
