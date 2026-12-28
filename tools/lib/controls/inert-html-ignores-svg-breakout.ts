import type { ControlFile } from "../controls.ts";

export const control: ControlFile = ({ contract }) => ({
  id: "inert-html-ignores-svg-breakout",
  plants: "a breakout start tag stays inside svg, so a link after <svg><p> is refused",
  mutations: [{ file: "src/worker/lib/inert-html.ts", find: "if (breaksOut(tag, t.attrs)) {", replace: 'if (tag === "never") {' }],
  run: contract("contract-webmention-foreign-content"),
  expect: /4: <p> didn't break out of svg/,
});
