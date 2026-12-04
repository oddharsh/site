import type { ControlFile } from "../controls.ts";

export const control: ControlFile = ({ contract }) => ({
  id: "critical-css-root-pruning",
  plants: "critical CSS stops pruning unreferenced :root custom properties",
  mutations: [
    {
      file: "tools/lib/critical-css.ts",
      find: "return pruneRootVars(keep(luna), `${html}\\n${scriptSrc}\\n${extraRefs}`, scriptWords);",
      replace: "return keep(luna);",
    },
  ],
  run: contract("contract-a-non-blocking-page-paints-from-a-subset-of-luna"),
  expect: /--dead:#222/,
});
