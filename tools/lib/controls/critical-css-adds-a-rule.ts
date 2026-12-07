import type { ControlFile } from "../controls.ts";

export const control: ControlFile = ({ BUILD }) => ({
  id: "critical-css-adds-a-rule",
  plants: "the critical-CSS subset carries a rule luna.css doesn't, which would change /garage's settled render",
  mutations: [
    {
      file: "tools/lib/critical-css.ts",
      find: "  return pruneRootVars(keep(luna), `${html}\\n${scriptSrc}\\n${extraRefs}`, scriptWords);",
      replace: '  return pruneRootVars(keep(luna), `${html}\\n${scriptSrc}\\n${extraRefs}`, scriptWords) + ".planted{color:red}";',
    },
  ],
  run: BUILD,
  expect: /critical-css: the \/luna\.css subset is not an ordered subset of it/,
});
