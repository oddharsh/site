import type { ControlFile } from "../controls.ts";

export const control: ControlFile = ({ contract }) => ({
  id: "controls-skip-a-page-no-sweep-reads",
  plants: "act-check samples pages on a push too, while the push still skips the baselines act-check is meant to prove",
  gotcha: 130,
  mutations: [
    {
      file: ".github/workflows/ci.yml",
      find: "        run: bun run act:check -- $PICK",
      replace: "        run: bun run act:check -- --changed HEAD^1 --sample 5",
    },
  ],
  run: contract("contract-controls-skip-only-what-validate-runs"),
  expect: /act-check no longer runs `run: bun run act:check -- \$PICK`/,
});
