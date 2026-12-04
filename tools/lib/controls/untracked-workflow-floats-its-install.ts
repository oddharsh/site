import type { ControlFile } from "../controls.ts";

// One of a group; untracked-script-skips-strict-mode.ts says what the group covers.
export const control: ControlFile = ({ contract }) => ({
  id: "untracked-workflow-floats-its-install",
  plants: "a new workflow, not yet added, whose bun install drops --frozen-lockfile",
  gotcha: 91,
  mutations: [
    {
      file: ".github/workflows/control-probe.yml",
      create: "name: probe\non: push\njobs:\n  probe:\n    runs-on: ubuntu-latest\n    steps:\n      - run: bun install\n",
      untracked: true,
    },
  ],
  run: contract("contract-every-install-obeys-the-supply-chain-floor"),
  expect: /control-probe\.yml:\d+: - run: bun install/,
});
