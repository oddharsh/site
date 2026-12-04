import type { ControlFile } from "../controls.ts";

export const control: ControlFile = ({ contract }) => ({
  id: "min-css-literal-reads-source-as-value",
  plants: "the /*min*/ splice hands Lightning CSS a template literal's source text instead of its value, so terminal.ts's \\n reaches CSS as an escaped n",
  mutations: [{ file: "tools/lib/css-literal.ts", find: "    const cooked = cookTemplate(raw);", replace: "    const cooked = raw;" }],
  run: contract("contract-min-css-literals-round-trip-any-escape"),
  expect: /seed 3832152806, case 0: the minifier saw /,
});
