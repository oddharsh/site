import type { ControlFile } from "../controls.ts";

// One of a group; encodebody-dropped-in-workerd.ts says what the group covers.
export const control: ControlFile = ({ contract }) => ({
  id: "early-data-guard-dropped-from-dispatch",
  plants: "the dispatcher stops calling the early-data guard, so a replayed 0-RTT /hit ticks the counter twice",
  mutations: [
    {
      file: "src/worker/dispatch.ts",
      find: "    const tooEarly = earlyDataDenial(request, pathname);\n    if (tooEarly) return tooEarly;\n",
      replace: "",
    },
  ],
  run: contract("contract-the-dispatch-pipeline"),
  expect: /a replayable GET-shaped write is refused in early data/,
});
