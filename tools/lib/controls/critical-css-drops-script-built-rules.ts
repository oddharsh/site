import type { ControlFile } from "../controls.ts";

export const control: ControlFile = ({ contract }) => ({
  id: "critical-css-drops-script-built-rules",
  plants: "the critical-CSS subset stops keeping rules for elements nav.js builds, so /garage shifts when luna.css lands",
  mutations: [
    {
      file: "tools/lib/critical-css.ts",
      find: " || namedInScripts(branch, scriptWords)",
      replace: "",
    },
  ],
  run: contract("contract-a-non-blocking-page-paints-from-a-subset-of-luna"),
  expect: /a rule only the page's scripts can match was dropped/,
});
