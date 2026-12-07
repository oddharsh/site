import type { ControlFile } from "../controls.ts";

export const control: ControlFile = ({ contract }) => ({
  id: "accept-wildcard-overrides-a-refusal",
  plants: "acceptQ takes the highest q of any matching range, so */* lifts an explicit text/markdown;q=0 back to 1",
  mutations: [{ file: "src/worker/lib/http.ts", find: "    if (rank > specificity) {", replace: "    if (q > best) {" }],
  run: contract("contract-accept-negotiation-agrees-with-a-reference"),
  expect: /seed 1331428443, case \d+: wants(Markdown|Json) on/,
});
