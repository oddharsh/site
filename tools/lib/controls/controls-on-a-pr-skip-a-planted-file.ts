import type { ControlFile } from "../controls.ts";

export const control: ControlFile = ({ contract }) => ({
  id: "controls-on-a-pr-skip-a-planted-file",
  plants: "reached() stops reading planted files, so a pull request that edits the code a guard's defect is planted in never plants that control before merge",
  mutations: [
    {
      file: "tools/lib/controls.ts",
      find: " || c.mutations.some((m) => files.has(m.file)),",
      replace: ",",
    },
  ],
  run: contract("contract-controls-on-a-pr-plant-what-the-diff-reaches"),
  expect: /\[\s*"by-plant",?\s*\]/,
});
