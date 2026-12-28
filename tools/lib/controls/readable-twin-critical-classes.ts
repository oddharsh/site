import type { ControlFile } from "../controls.ts";

export const control: ControlFile = ({ contract }) => ({
  id: "readable-twin-critical-classes",
  plants: "critical CSS for a readable twin matches authored classes against renamed selectors",
  gotcha: 116,
  mutations: [
    {
      file: "tools/lib/critical-css.ts",
      find: "const subset = await criticalCss(css, matchingHtml, scripts, siblingCss);",
      replace: "const subset = await criticalCss(css, html, scripts, siblingCss);",
    },
  ],
  run: contract("contract-a-non-blocking-page-paints-from-a-subset-of-luna"),
  expect: /the readable twin must carry the served page's critical rules/,
});
