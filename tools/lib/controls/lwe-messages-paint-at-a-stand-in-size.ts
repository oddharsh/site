import type { ControlFile } from "../controls.ts";

export const control: ControlFile = (_kit) => ({
  id: "lwe-messages-paint-at-a-stand-in-size",
  plants: "every /lwe message gets content-visibility: auto with a 90px stand-in, so the first frame draws them at 90px and the next moves them",
  gotcha: 103,
  mutations: [
    {
      file: "src/styles/lwe-base.css",
      find: ".msg { display: grid; grid-template-columns: 26px 1fr; gap: 8px; align-items: start; }",
      replace:
        ".msg { display: grid; grid-template-columns: 26px 1fr; gap: 8px; align-items: start; content-visibility: auto; contain-intrinsic-size: auto 90px; }",
    },
  ],
  run: ["bun", "tools/check-browser.ts", "--only", "/lwe/knots", "--viewport", "phone"],
  expect: /FAIL {2}shift {2}\/lwe\/knots {2}/,
});
