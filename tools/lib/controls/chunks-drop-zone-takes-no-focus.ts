import type { ControlFile } from "../controls.ts";

export const control: ControlFile = (_kit) => ({
  id: "chunks-drop-zone-takes-no-focus",
  plants: "/garage/chunks's drop zone, a label acting as a button, loses its tabindex, so a mouse can use it and the Tab key can't reach it",
  gotcha: 110,
  mutations: [{ file: "src/pages/garage/chunks.html", find: 'for="file" tabindex="0" role="button"', replace: 'for="file" role="button"' }],
  run: ["bun", "tools/check-interactions.ts", "--only", "/garage/chunks"],
  expect: /FAIL {2}focus {2}\/garage\/chunks {2}/,
});
