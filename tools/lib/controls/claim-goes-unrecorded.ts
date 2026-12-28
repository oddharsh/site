import type { ControlFile } from "../controls.ts";

export const control: ControlFile = ({ contract }) => ({
  id: "claim-goes-unrecorded",
  plants: "a page says 'currently' with no record of when it was verified",
  mutations: [
    {
      file: "src/pages/garage/vt-check.html",
      find: "This diagnostic pair keeps its own opt-in",
      replace: "This diagnostic pair currently keeps its own opt-in",
    },
  ],
  run: contract("contract-every-claim-has-a-fresh-record"),
  expect: /1 unmarked claim\(s\)[\s\S]*src\/pages\/garage\/vt-check\.html:\d+: "currently"/,
});
