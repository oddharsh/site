import type { ControlFile } from "../controls.ts";

export const control: ControlFile = ({ contract }) => ({
  id: "paint-diff-planted-control-blind",
  plants: "paint:diff passes a planted control whether or not its metric moved, so a blind instrument reads sighted",
  mutations: [{ file: "tools/lib/paint-diff.ts", find: "return must.filter((metric) => !r[metric].moved);", replace: "return [];" }],
  run: contract("contract-paint-diff-flags-a-move-and-not-noise"),
  expect: /a planted shift that never moved CLS must read blind/,
});
