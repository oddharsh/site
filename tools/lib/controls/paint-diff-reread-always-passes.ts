import type { ControlFile } from "../controls.ts";

export const control: ControlFile = ({ contract }) => ({
  id: "paint-diff-reread-always-passes",
  plants: "paint:diff passes a planted control once it has been read twice, so a blind instrument reads sighted",
  mutations: [{ file: "tools/lib/paint-diff.ts", find: "misses: missed(second) };", replace: "misses: [] };" }],
  run: contract("contract-paint-diff-flags-a-move-and-not-noise"),
  expect: /a control that misses both readings must read blind/,
});
