import type { ControlFile } from "../controls.ts";

export const control: ControlFile = ({ contract }) => ({
  id: "bun-audit-skips-lens-reader",
  plants: "deps-pin.yml runs bun audit only at the repo root, missing advisories in standalone lens-reader/bun.lock",
  gotcha: 146,
  mutations: [
    {
      file: ".github/workflows/deps-pin.yml",
      find: "            bun audit --cwd lens-reader\n",
      replace: "            # skipped lens-reader audit\n",
    },
  ],
  run: contract("contract-bun-audit-covers-every-lockfile"),
  expect: /deps-pin\.yml Audit step gap/,
});
