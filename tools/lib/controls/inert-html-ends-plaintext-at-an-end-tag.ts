import type { ControlFile } from "../controls.ts";

export const control: ControlFile = ({ contract }) => ({
  id: "inert-html-ends-plaintext-at-an-end-tag",
  plants: "inertElementEnd closes <plaintext> at </plaintext>, though nothing ends it but the document",
  mutations: [{ file: "src/worker/lib/inert-html.ts", find: '  if (name === "plaintext") return -1; // no end tag ends it; the document does\n', replace: "" }],
  run: contract("contract-webmention-a-link-is-only-a-rendered-link"),
  expect: /<\/plaintext> ended a <plaintext>/,
});
