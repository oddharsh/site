import type { ControlFile } from "../controls.ts";

export const control: ControlFile = ({ contract }) => ({
  id: "access-page-computed-write-taints-node",
  plants: "a computed property write n[key] = ... onto a DOM-populated record before innerHTML, reopening CodeQL js/xss-through-dom",
  gotcha: 145,
  mutations: [
    {
      file: "src/pages/access/index.html",
      find: `        const val = n.why.slice(cut + label.length).trim();
        if (label === "Bet:") n.bet = val;
        else if (label === "Costs:") n.costs = val;
        else {
          n.blocker = val;
          n.blockerLabel = label.slice(0, -1);
        }`,
      replace: `        const key = label === "Bet:" ? "bet" : label === "Costs:" ? "costs" : "blocker";
        n[key] = n.why.slice(cut + label.length).trim();
        if (key === "blocker") n.blockerLabel = label.slice(0, -1);`,
    },
  ],
  run: contract("contract-codeql-guards"),
  expect: /computed write n\[\.\.\.\] on a DOM-populated record collapses static taint onto every field \(gotcha 145\)/,
});
