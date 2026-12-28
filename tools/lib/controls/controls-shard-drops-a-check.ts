import type { ControlFile } from "../controls.ts";

export const control: ControlFile = ({ contract }) => ({
  id: "controls-shard-drops-a-check",
  plants:
    "shard() numbers its shards from 0 while --shard counts from 1, so on a push the first shard's checks run nowhere and every shard still prints all caught",
  mutations: [
    {
      file: "tools/lib/controls.ts",
      find: "owner.set(check, i + 1);",
      replace: "owner.set(check, i);",
    },
  ],
  run: contract("contract-controls-shards-run-each-control-once"),
  expect: /don't run every control exactly once/,
});
