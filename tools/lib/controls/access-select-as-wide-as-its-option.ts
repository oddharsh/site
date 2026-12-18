import type { ControlFile } from "../controls.ts";

export const control: ControlFile = (_kit) => ({
  id: "access-select-as-wide-as-its-option",
  plants: "/access's toolbar select stops shrinking, so WebKit draws it as wide as its longest option and the page scrolls sideways at 320px",
  gotcha: 109,
  mutations: [{ file: "src/pages/access/index.html", find: ".bar-grp select{min-width:0;flex:0 1 auto}", replace: ".bar-grp select{flex:0 1 auto}" }],
  run: ["bun", "tools/check-browser.ts", "--only", "/access", "--viewport", "phone", "--engine", "webkit"],
  expect: /FAIL {2}scroll \/access {2}320px: /,
});
