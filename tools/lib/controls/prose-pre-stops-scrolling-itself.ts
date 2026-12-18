import type { ControlFile } from "../controls.ts";

export const control: ControlFile = (_kit) => ({
  id: "prose-pre-stops-scrolling-itself",
  plants: "prose.css stops scrolling a <pre> in its own box, so /garage/pqc's code drags the whole window sideways on a phone",
  gotcha: 97,
  mutations: [{ file: "src/styles/prose.css", find: ":where(.prose) pre { overflow-x: auto; }\n", replace: "" }],
  run: ["bun", "tools/check-browser.ts", "--only", "/garage/pqc", "--viewport", "phone"],
  expect: /FAIL {2}scroll \/garage\/pqc {2}\d+px: /,
});
