import type { ControlFile } from "../controls.ts";

export const control: ControlFile = ({ contract }) => ({
  id: "paint-diff-reread-hides-the-noise-floor",
  plants: "paint:diff reads the unplanted control again when it moves, so a noise floor that moves half the time passes",
  mutations: [{ file: "tools/lib/paint-diff.ts", find: "if (must === null || misses.length === 0)", replace: "if (misses.length === 0)" }],
  run: contract("contract-paint-diff-flags-a-move-and-not-noise"),
  expect: /a noise floor that moved must not be read again/,
});
