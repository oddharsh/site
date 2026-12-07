import type { ControlFile } from "../controls.ts";

export const control: ControlFile = ({ contract }) => ({
  id: "contract-shared-imports-a-worker-module",
  plants: "contract-shared.ts re-exports a Worker module again, so every test's trace reads it and a change there reruns the suite",
  gotcha: 111,
  mutations: [
    {
      file: "tools/tests/contract-shared.ts",
      find: 'import test from "node:test";\n',
      replace: 'import test from "node:test";\nexport { handleTool } from "../../src/worker/terminal.ts";\n',
    },
  ],
  run: contract("contract-the-shared-test-helpers-import-nothing-from-the-repo"),
  expect: /contract-shared\.ts imports \.\.\/\.\.\/src\/worker\/terminal\.ts, which makes every test an input of it \(gotcha 111\)/,
});
