import type { ControlFile } from "../controls.ts";

export const control: ControlFile = (_kit) => ({
  id: "homepage-speaker-unsized-before-luna",
  plants: "the homepage's critical block stops sizing the speaker's image, so it draws the whole sprite sheet until luna.css lands",
  gotcha: 148,
  mutations: [
    {
      file: "src/pages/index.html",
      find: ".axp-trayico svg, .axp-trayico img, #axp-sound img { width",
      replace: ".axp-trayico svg, .axp-trayico img { width",
    },
  ],
  run: ["bun", "tools/check-browser.ts", "--only", "/", "--viewport", "phone"],
  expect: /FAIL {2}shift {2}\/ {2}/,
});
