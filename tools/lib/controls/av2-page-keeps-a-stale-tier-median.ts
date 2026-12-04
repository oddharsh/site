import type { ControlFile } from "../controls.ts";

export const control: ControlFile = ({ contract }) => ({
  id: "av2-page-keeps-a-stale-tier-median",
  plants: "/garage/av2 states the 600px tier's median from before #1222 removed 93 photos, the drift this check was added for",
  mutations: [{ file: "src/pages/garage/av2.html", find: "the median, 0.53,", replace: "the median, 0.67," }],
  run: contract("contract-av2-tier-figures-match-the-shipped-tier"),
  expect: /the thin end, tier size and median must match the shipped 600px tier/,
});
