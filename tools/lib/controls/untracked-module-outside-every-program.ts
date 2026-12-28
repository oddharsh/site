import type { ControlFile } from "../controls.ts";

// One of a group; untracked-script-skips-strict-mode.ts says what the group covers.
export const control: ControlFile = (_kit) => ({
  id: "untracked-module-outside-every-program",
  plants: "a new .ts file, not yet added, that no tsconfig names, so the type-aware lint never reads it",
  gotcha: 91,
  mutations: [{ file: "public/control-probe.ts", create: "export const probe = 1;\n", untracked: true }],
  run: ["bun", "run", "typecheck"],
  expect: /public\/control-probe\.ts: belongs to no bun check program/,
});
