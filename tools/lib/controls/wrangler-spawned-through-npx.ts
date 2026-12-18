import type { ControlFile } from "../controls.ts";

export const control: ControlFile = ({ contract }) => ({
  id: "wrangler-spawned-through-npx",
  plants: "wrangler:site spawns npx, which fetches whatever wrangler it can't resolve",
  gotcha: 29,
  mutations: [
    {
      file: "tools/wrangler-site.ts",
      find: 'const result = spawnSync(cmd, argv, { stdio: "inherit" });',
      replace: 'const result = spawnSync("npx", ["wrangler", ...argv.slice(1)], { stdio: "inherit" });',
    },
  ],
  run: contract("contract-the-typescript-quarantine"),
  expect: /wrangler-site\.ts: spawns "npx"/,
});
