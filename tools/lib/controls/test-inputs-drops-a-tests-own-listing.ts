import type { ControlFile } from "../controls.ts";

export const control: ControlFile = ({ contract }) => ({
  id: "test-inputs-drops-a-tests-own-listing",
  plants: "accesses() never sees the runner's startup end, so a test that lists src/pages itself is skipped when a page is added there",
  gotcha: 124,
  mutations: [{ file: "tools/test-inputs.ts", find: " && Number(ret) >= 0) starting = false;", replace: " && Number(ret) < -1) starting = false;" }],
  run: contract("contract-test-inputs-select-what-a-diff-can-reach"),
  expect: /a test that lists a directory was skipped when an entry was added there/,
});
