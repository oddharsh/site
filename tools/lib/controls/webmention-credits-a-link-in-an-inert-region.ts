import type { ControlFile } from "../controls.ts";

export const control: ControlFile = ({ contract }) => ({
  id: "webmention-credits-a-link-in-an-inert-region",
  plants: "linkKind counts a link inside a <template>, which no browser puts in the page",
  mutations: [{ file: "src/worker/webmention.ts", find: "new HTMLRewriter().on(`template ${link}`, {", replace: "new HTMLRewriter().on(`none ${link}`, {" }],
  run: contract("contract-webmention-a-link-is-only-a-rendered-link"),
  expect: /seed 3042489332, case 53:/,
});
