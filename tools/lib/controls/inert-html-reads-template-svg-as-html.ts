import type { ControlFile } from "../controls.ts";

export const control: ControlFile = ({ contract }) => ({
  id: "inert-html-reads-template-svg-as-html",
  plants: "svg and math inside a template open HTML elements, so their CDATA and <style> follow HTML rules",
  mutations: [{ file: "src/worker/lib/inert-html.ts", find: '} else if (tag === "svg" || tag === "math") {', replace: '} else if (tag === "never") {' }],
  run: contract("contract-webmention-foreign-content"),
  expect: /2: CDATA in a template's svg read as a bogus comment/,
});
