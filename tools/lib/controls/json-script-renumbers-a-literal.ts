import type { ControlFile } from "../controls.ts";

export const control: ControlFile = ({ contract }) => ({
  id: "json-script-renumbers-a-literal",
  plants: "minifyJsonScript serializes through a plain JSON.parse again, with the literal guard gone, so 9007199254740993 ships as 9007199254740992",
  mutations: [
    { file: "tools/lib/json-script.ts", find: "JSON.stringify(JSON.parse(body, preserveNumbers))", replace: "JSON.stringify(JSON.parse(body))" },
    { file: "tools/lib/json-script.ts", find: "if (!isDeepStrictEqual(before, after)) {", replace: "if (before === after) {" },
  ],
  run: contract("contract-json-script-keeps-every-literal"),
  expect: /seed 3460014805, case 13: /,
});
