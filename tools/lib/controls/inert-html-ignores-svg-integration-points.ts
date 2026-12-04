import type { ControlFile } from "../controls.ts";

export const control: ControlFile = ({ contract }) => ({
  id: "inert-html-ignores-svg-integration-points",
  plants: "foreignObject, desc and title stay svg, so a <style> inside one doesn't hide a </svg>",
  mutations: [
    {
      file: "src/worker/lib/inert-html.ts",
      find: 'if (ns === "svg" && (name === "foreignobject" || name === "desc" || name === "title")) return { name, ns, integration: "html" };',
      replace: 'if (ns === "never") return { name, ns, integration: "html" };',
    },
  ],
  run: contract("contract-webmention-foreign-content"),
  expect: /3: <style> in foreignObject wasn't raw text/,
});
