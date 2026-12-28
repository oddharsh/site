import type { ControlFile } from "../controls.ts";

export const control: ControlFile = ({ contract }) => ({
  id: "photo-source-check-reads-a-prefix",
  plants: "the photo source check tests whether a path starts with the folder's path, so a sibling folder like source-old passes as inside source",
  mutations: [
    {
      file: "tools/photos/photo-inputs.ts",
      find: 'if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {',
      replace: "if (!file.startsWith(root)) {",
    },
  ],
  run: contract("contract-photo-pipeline-ingest-inputs"),
  expect: /new photos come from the source folder and nowhere else/,
});
