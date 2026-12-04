import type { ControlFile } from "../controls.ts";

export const control: ControlFile = ({ contract }) => ({
  id: "verdict-watch-forgets-its-memory-file",
  plants: "a verdict watch whose landed sentence no longer names the memory file, so a moved row's issue says what landed but not which decline to re-measure",
  mutations: [{ file: "tools/lib/upstream-watches.ts", find: ".map((w) => ({ ...w, landed:", replace: ".map((w) => ({ ...w, unused:" }],
  run: [...contract("contract-canary-tripwire-proposes-nothing"), "-t", "a verdict watch that moves"],
  expect: /moved and the issue does not name bun-minifier-not-a-swap\.md/,
});
