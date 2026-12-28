import type { ControlFile } from "../controls.ts";

export const control: ControlFile = (_kit) => ({
  id: "new-type-error",
  plants: "a fresh type error in a Worker module, past the ratcheted baseline",
  mutations: [{ file: "src/worker/lib/control-probe.ts", create: "export const probe: number = 'not a number';\n" }],
  run: ["bun", "run", "typecheck"],
  expect: /control-probe\.ts: 1 error\(s\), and the baseline has none for it/,
});
