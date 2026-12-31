import type { ControlFile } from "../controls.ts";

export const control: ControlFile = ({ contract }) => ({
  id: "startup-check-runs-under-bun",
  plants: "`cf workers check` runs under bun, which profiles an idle Worker and exits 0",
  gotcha: 38,
  mutations: [
    {
      file: "tools/lib/cf.ts",
      find: '.join(" ") === "workers check"',
      replace: '.join(" ") === "workers profile"',
    },
  ],
  run: contract("contract-the-cf-helper-reads-what-the-config-declares"),
  expect: /workers check --prebuilt/,
});
