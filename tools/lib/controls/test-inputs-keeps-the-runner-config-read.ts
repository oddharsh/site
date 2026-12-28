import type { ControlFile } from "../controls.ts";

export const control: ControlFile = ({ contract }) => ({
  id: "test-inputs-keeps-the-runner-config-read",
  plants: "entry() keeps the runner's startup read of bunfig.toml and package.json, so a [lint] rule or a new script selects the whole suite",
  gotcha: 126,
  mutations: [{ file: "tools/test-inputs.ts", find: "    if (startup && RUNNER.includes(rel)) continue;\n", replace: "" }],
  run: contract("contract-test-inputs-select-what-a-diff-can-reach"),
  expect: /the runner's config read leaked into a test's inputs/,
});
