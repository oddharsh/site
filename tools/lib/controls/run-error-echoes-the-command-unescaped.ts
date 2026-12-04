import type { ControlFile } from "../controls.ts";

// One of a group; coffee-availability-answers-503-with-slots.ts says what the group covers.
export const control: ControlFile = ({ contract, NARROWED }) => ({
  id: "run-error-echoes-the-command-unescaped",
  plants: "the /run handler prints an unknown command into its error without escaping it, so ?cmd=<script> runs",
  gotcha: 111,
  mutations: [{ file: "src/worker/run.ts", find: "<b>Windows cannot find '${esc(cmd)}'.</b>", replace: "<b>Windows cannot find '${cmd}'.</b>" }],
  run: NARROWED,
  expect: /contract-run-opens-any-page\.test\.ts:\n[\s\S]*\(fail\) a miss keeps the Run error and offers a filled-in search/,
});
