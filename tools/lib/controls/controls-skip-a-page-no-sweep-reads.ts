import type { ControlFile } from "../controls.ts";

export const control: ControlFile = ({ contract }) => ({
  id: "controls-skip-a-page-no-sweep-reads",
  plants: "browser-check samples pages on a push too, while the push still skips the baselines browser-check is meant to prove",
  gotcha: 130,
  mutations: [
    {
      file: ".github/workflows/ci.yml",
      find: "--engine ${{ matrix.engine }} $PICK",
      replace: "--engine ${{ matrix.engine }} --changed HEAD^1 --sample 5",
    },
  ],
  run: contract("contract-controls-skip-only-what-validate-runs"),
  expect: /browser-check no longer runs `run: bun run browser:check/,
});
