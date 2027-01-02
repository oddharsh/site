import type { ControlFile } from "../controls.ts";

export const control: ControlFile = (_kit) => ({
  id: "a-reload-jumps-after-the-first-frame",
  plants: "nav.js scrolls a reloaded page at boot, two frames after the first one showed the reader's place",
  gotcha: 148,
  mutations: [
    {
      file: "src/client/nav.ts",
      find: '    restoreScroll();\n    addEventListener("load", restoreScroll, { once: true });',
      replace: '    sc.scrollTop = 0;\n    addEventListener("load", restoreScroll, { once: true });',
    },
  ],
  run: ["bun", "tools/check-browser.ts", "--only", "/garage", "--viewport", "desktop"],
  expect: /FAIL {2}still {2}\/garage {2}1280px on a reload: main#main\.content scrolled itself/,
});
