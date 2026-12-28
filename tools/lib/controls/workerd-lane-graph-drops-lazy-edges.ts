import type { ControlFile } from "../controls.ts";

export const control: ControlFile = ({ contract }) => ({
  id: "workerd-lane-graph-drops-lazy-edges",
  plants: "importGraph() trusts `external` in Bun's metafile, so a test that reaches Worker code through import() leaves the workerd lane",
  mutations: [
    {
      file: "tools/lib/workerd-lane.ts",
      find: "      if (i.entryPoint !== undefined) return [i.entryPoint];\n",
      replace: "",
    },
  ],
  run: contract("contract-the-workerd-lane-sorts-every-difference"),
  expect: /lazy\.ts/,
});
