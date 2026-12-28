import type { ControlFile } from "../controls.ts";

export const control: ControlFile = ({ contract }) => ({
  id: "test-placed-away-from-what-it-covers",
  plants: "a new tools/tests/ file that imports only src/worker/lib, which belongs in src/worker/lib/tests/",
  mutations: [
    {
      file: "tools/tests/contract-planted-away-from-its-module.test.ts",
      create:
        'import { test } from "./contract-shared.ts";\nimport { asRecord } from "../../src/worker/lib/parse.ts";\ntest("planted", () => void asRecord({}));\n',
    },
  ],
  run: contract("contract-tests-live-beside-what-they-cover"),
  expect: /contract-planted-away-from-its-module\.test\.ts covers src\/worker\/lib\/ alone, so it belongs in src\/worker\/lib\/tests\//,
});
