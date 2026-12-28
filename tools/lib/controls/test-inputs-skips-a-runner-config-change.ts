import type { ControlFile } from "../controls.ts";

export const control: ControlFile = ({ contract }) => ({
  id: "test-inputs-skips-a-runner-config-change",
  plants: "select() stops treating a runner config change the runner reads as global, so a [test] or test-script change runs only the tests that read the file",
  gotcha: 126,
  mutations: [{ file: "tools/test-inputs.ts", find: " || (RUNNER.includes(c) && !inert.includes(c))", replace: "" }],
  run: contract("contract-test-inputs-select-what-a-diff-can-reach"),
  expect: /a runner config change the runner reads must run everything/,
});
