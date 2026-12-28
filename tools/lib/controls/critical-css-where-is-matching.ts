import type { ControlFile } from "../controls.ts";

export const control: ControlFile = ({ contract }) => ({
  id: "critical-css-where-is-matching",
  plants: "critical CSS stops expanding :where() and :is() so unused widget rules leak into every subset",
  mutations: [
    {
      file: "tools/lib/critical-css.ts",
      find: 'if (!isElement && (name === "where" || name === "is")) {',
      replace: "if (false) {",
    },
  ],
  run: contract("contract-a-non-blocking-page-paints-from-a-subset-of-luna"),
  expect: /unused :where\(\) rule must be dropped/,
});
