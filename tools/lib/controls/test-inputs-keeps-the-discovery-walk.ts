import type { ControlFile } from "../controls.ts";

export const control: ControlFile = ({ contract }) => ({
  id: "test-inputs-keeps-the-discovery-walk",
  plants: "entry() keeps the listings bun test's discovery walk makes, so adding any file under src/dict selects the whole suite",
  gotcha: 124,
  mutations: [{ file: "tools/test-inputs.ts", find: "    if (listed && startup) continue;\n", replace: "" }],
  run: contract("contract-test-inputs-select-what-a-diff-can-reach"),
  expect: /the runner's discovery walk leaked into a test's inputs/,
});
