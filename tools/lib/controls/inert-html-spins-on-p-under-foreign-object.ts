import type { ControlFile } from "../controls.ts";

export const control: ControlFile = ({ contract }) => ({
  id: "inert-html-spins-on-p-under-foreign-object",
  plants: "a </p> under <foreignObject> goes back through the loop instead of to the HTML rules, so the scan never advances",
  mutations: [
    {
      file: "src/worker/lib/inert-html.ts",
      find: "        if (stack.length === 0) return lt;\n        if (htmlEndTag(stack, tag)) return t.end;\n",
      replace: "        if (stack.length === 0) return lt;\n        i = lt;\n",
    },
  ],
  run: contract("contract-webmention-foreign-content"),
  expect: /inert-html: no progress at/,
});
