import type { ControlFile } from "../controls.ts";

export const control: ControlFile = ({ contract }) => ({
  id: "claim-view-transitions-come-back",
  plants: "luna.css opts the whole site back in to cross-document view transitions",
  mutations: [{ file: "src/styles/luna.css", find: ".claim { text-decoration:", replace: "@view-transition { navigation: auto; }\n.claim { text-decoration:" }],
  run: contract("contract-claims-hold"),
  expect: /only the vt-check mule pair may opt in/,
});
