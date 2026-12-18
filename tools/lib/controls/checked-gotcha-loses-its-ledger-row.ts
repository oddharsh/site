import type { ControlFile } from "../controls.ts";

export const control: ControlFile = ({ contract }) => ({
  id: "checked-gotcha-loses-its-ledger-row",
  plants: "a gotcha that names a check has neither a control nor a row in UNCONTROLLED",
  mutations: [
    {
      file: "tools/tests/contract-every-checked-gotcha-has-a-control.test.ts",
      find: '  [3, "backlog"],\n  [14, "backlog"],\n',
      replace: '  [14, "backlog"],\n',
    },
  ],
  run: contract("contract-every-checked-gotcha-has-a-control"),
  expect: /names tools\/tests\/contract-photo-pipeline-failures\.test\.ts but no control claims it/,
});
