import type { ControlFile } from "../controls.ts";

export const control: ControlFile = ({ contract }) => ({
  id: "accept-tie-goes-to-html",
  plants: "wantsMarkdown breaks an equal-q tie toward HTML, so text/markdown, text/html, */* (what Claude Code sends) gets markup",
  mutations: [{ file: "src/worker/lib/http.ts", find: "  if (markdownQ !== htmlQ) return markdownQ > htmlQ;", replace: "  return markdownQ > htmlQ;" }],
  run: contract("contract-accept-negotiation-agrees-with-a-reference"),
  expect: /seed 1331428443, case 5: wantsMarkdown on/,
});
