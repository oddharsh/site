import type { ControlFile } from "../controls.ts";

export const control: ControlFile = ({ contract }) => ({
  id: "paint-diff-unplanted-control-blind",
  plants: "paint:diff stops judging the unplanted control, so the noise floor can move unseen",
  mutations: [{ file: "tools/lib/paint-diff.ts", find: "if (must === null) return METRICS", replace: "if (must === null) return [] || METRICS" }],
  run: contract("contract-paint-diff-flags-a-move-and-not-noise"),
  expect: /an unplanted FCP move must read blind/,
});
