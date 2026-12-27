import type { ControlFile } from "../controls.ts";

export const control: ControlFile = ({ contract }) => ({
  id: "cf-spawned-through-npx",
  plants: "bun run cf spawns npx, which fetches whatever cf it can't resolve",
  gotcha: 29,
  mutations: [
    {
      file: "tools/cf.ts",
      find: "const result = spawnSync(cmd, argv, {",
      replace: 'const result = spawnSync("npx", ["cf", ...argv.slice(1)], {',
    },
  ],
  run: contract("contract-the-typescript-quarantine"),
  expect: /cf\.ts: spawns "npx"/,
});
