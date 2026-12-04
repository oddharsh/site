import type { ControlFile } from "../controls.ts";

export const control: ControlFile = ({ contract }) => ({
  id: "paint-diff-ttfb-floor-zero",
  plants: "paint:diff drops the TTFB floor to 0, so a sub-millisecond lean on identical documents flags as a Worker regression",
  mutations: [{ file: "tools/lib/paint-diff.ts", find: "ttfb: 5 }", replace: "ttfb: 0 }" }],
  run: contract("contract-paint-diff-flags-a-move-and-not-noise"),
  expect: /a lean inside the runner's noise must not flag/,
});
