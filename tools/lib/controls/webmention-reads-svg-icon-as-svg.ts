import type { ControlFile } from "../controls.ts";

export const control: ControlFile = ({ contract }) => ({
  id: "webmention-reads-svg-icon-as-svg",
  plants: "documentContent opens an inert region at <svg-icon>, so the rest of the page is dropped and a real mention refused",
  mutations: [{ file: "src/worker/webmention.ts", find: "|plaintext)(?=[\\t\\n\\f\\r />])/gi;", replace: "|plaintext)\\b/gi;" }],
  run: contract("contract-webmention-a-link-is-only-a-rendered-link"),
  expect: /seed 11532, case 13:/,
});
