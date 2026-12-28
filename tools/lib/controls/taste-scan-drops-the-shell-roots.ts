import type { ControlFile } from "../controls.ts";

export const control: ControlFile = (_kit) => ({
  id: "taste-scan-drops-the-shell-roots",
  plants: "the taste scan stops reading shellFiles(), so src/client and src/styles go unread and web-font-in-luna's planted @font-face builds clean",
  gotcha: 55,
  mutations: [
    {
      file: "tools/build/invariants.ts",
      find: "      ...(await servedFiles(activeText)),\n      ...(await shellFiles()),\n",
      replace: "      ...(await servedFiles(activeText)),\n",
    },
  ],
  run: ["bun", "tools/controls.ts", "web-font-in-luna"],
  expect: /BLIND +web-font-in-luna /,
});
