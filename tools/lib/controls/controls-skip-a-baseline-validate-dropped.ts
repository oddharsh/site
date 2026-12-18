import type { ControlFile } from "../controls.ts";

export const control: ControlFile = ({ contract }) => ({
  id: "controls-skip-a-baseline-validate-dropped",
  plants: "validate stops running routes:check while PROVEN_BY_VALIDATE still skips its baseline, so a red route oracle's controls read as caught",
  gotcha: 130,
  mutations: [
    {
      file: ".github/workflows/ci.yml",
      find: "        run: bun run routes:check --prebuilt .cloudflare/output/v1/workers/default/bundle",
      replace: "        run: echo route oracle off",
    },
  ],
  run: contract("contract-controls-skip-only-what-validate-runs"),
  expect: /validate no longer runs `bun run routes:check --prebuilt \.cloudflare\/output\/v1\/workers\/default\/bundle`/,
});
