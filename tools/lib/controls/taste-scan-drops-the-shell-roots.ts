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
  // The scan runs first. When it misses luna.css, the build goes on to Shave, which
  // refuses @font-face since #2477, so the planted font still stops the build but
  // for a reason web-font-in-luna doesn't accept.
  expect: /BLIND +web-font-in-luna |WRONG REASON +web-font-in-luna [\s\S]*shave\(css\): unknown at-rule @font-face/,
});
