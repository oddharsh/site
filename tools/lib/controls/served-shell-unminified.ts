import type { ControlFile } from "../controls.ts";

// One of a group; encodebody-dropped-in-workerd.ts says what the group covers.
export const control: ControlFile = (_kit) => ({
  id: "served-shell-unminified",
  plants: "build.ts ships a shell script's readable source under the deploy banner, the bypass #1392's size tripwire exists for",
  // One shell, and the banner and marker survive, so only the size row can
  // fail. nav-tips is the row with the least headroom (0.60 of its source on
  // 2026-10-17). Planted on nav.js, the build failed first: the CSS mangler
  // reads a comment in the unminified source as a runtime-built property name.
  mutations: [{ file: "tools/build.ts", find: "  const min = banner + code;", replace: '  const min = banner + (file === "nav-tips.js" ? src : code);' }],
  run: ["sh", "-c", "bun run perf-budget && bun run routes:check"],
  expect: /\/nav-tips\.js +<- size \d+B > \d+B, 0\.8 of src\/client\/nav-tips\.ts/,
});
