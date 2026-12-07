import type { ControlFile } from "../controls.ts";

export const control: ControlFile = ({ contract }) => ({
  id: "minify-diff-counts-a-stray-step-in-one-mutant-record",
  plants: "the page differential stops masking a step label only one record of b has, so a control that detached once under load reads as a catch",
  mutations: [
    {
      file: "tools/check-minify-diff.ts",
      find: "      if (again.some((rr) => rr.steps[i]?.step !== sb?.step)) {\n        skipped++;\n        continue;\n      }\n",
      replace: "",
    },
  ],
  run: contract("contract-a-minify-diff-needs-a-difference-to-repeat"),
  expect: /step 1 \(click 0 button#\.chip \/ click 0 gone\): DOM differs/,
});
