import type { ControlFile } from "../controls.ts";

// One of a group; encodebody-dropped-in-workerd.ts says what the group covers.
export const control: ControlFile = ({ contract }) => ({
  id: "lens-compare-without-a-board",
  plants: "compareLensTargets stops passing the discovery board, so both cold sides run live and bill 72 subrequests",
  gotcha: 36,
  mutations: [
    {
      file: "src/worker/lens.ts",
      find: "lensInspect(url, env, { skipBotViews: opts.skipBotViews !== false, board, side, signal: opts.signal })",
      replace: "lensInspect(url, env, { skipBotViews: opts.skipBotViews !== false, side, signal: opts.signal })",
    },
  ],
  run: contract("contract-lens-compare-stays-under-the-subrequest-cap"),
  expect: /cold compare spent 72 subrequests/,
});
