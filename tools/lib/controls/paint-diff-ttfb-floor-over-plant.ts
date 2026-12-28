import type { ControlFile } from "../controls.ts";

export const control: ControlFile = ({ contract }) => ({
  id: "paint-diff-ttfb-floor-over-plant",
  plants: "paint:diff raises the TTFB floor past the 60 ms a 60 ms Worker wait reads, so a serving-path regression on every document reads flat",
  mutations: [{ file: "tools/lib/paint-diff.ts", find: "ttfb: 5 }", replace: "ttfb: 61 }" }],
  run: contract("contract-paint-diff-flags-a-move-and-not-noise"),
  expect: /a Worker delay must move the pooled TTFB/,
});
