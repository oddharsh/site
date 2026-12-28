import type { ControlFile } from "../controls.ts";

export const control: ControlFile = (_kit) => ({
  id: "act-check-credits-the-window-raise",
  plants: "act:check counts nav.ts raising a window's z-index as the first press's effect, so a dead first button reads alive",
  gotcha: 122,
  mutations: [
    {
      file: "tools/check-interactions.ts",
      find: '          if (unraised(r.oldValue) === unraised(r.target.getAttribute("style"))) continue;\n',
      replace: "",
    },
  ],
  run: ["bun", "tools/check-interactions.ts", "--only", "/garage/chunks"],
  expect: /act:check is BLIND\. dead: the planted #\S+ read/,
});
