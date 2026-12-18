import type { ControlFile } from "../controls.ts";

export const control: ControlFile = ({ contract }) => ({
  id: "suite-starts-beside-the-background-build",
  plants: "validate drops its wait on the background build, so the steps that read .build/ start beside it and its tests skip instead of failing",
  gotcha: 54,
  mutations: [
    {
      file: ".github/workflows/ci.yml",
      find: "      - name: Wait for the build\n        wait: build\n",
      replace: "",
    },
  ],
  run: contract("contract-ci-required-gate"),
  expect: /the manifest is cut from a finished build/,
});
