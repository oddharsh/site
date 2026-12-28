import type { ControlFile } from "../controls.ts";

export const control: ControlFile = ({ BUILD }) => ({
  id: "taskbar-floor-disagrees",
  plants: "cal's copy of the taskbar floor drifts from luna.css (30px to 28px)",
  gotcha: 80,
  mutations: [
    {
      file: "cal/src/templates.ts",
      find: "height: calc(100dvh - 30px - env(safe-area-inset-bottom, 0px));",
      replace: "height: calc(100dvh - 28px - env(safe-area-inset-bottom, 0px));",
    },
  ],
  run: BUILD,
  expect: /taskbar-floor disagrees across the critical-geometry copies/,
});
