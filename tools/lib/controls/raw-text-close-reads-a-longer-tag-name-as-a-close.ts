import type { ControlFile } from "../controls.ts";

export const control: ControlFile = ({ contract }) => ({
  id: "raw-text-close-reads-a-longer-tag-name-as-a-close",
  plants: "closeTagSource loses its lookahead, so </scriptfoo> inside a script body ends the script and the rest of the body reads as prose",
  mutations: [{ file: "tools/lib/html-raw-text.ts", find: "`</${tag}(?=[\\\\t\\\\n\\\\f\\\\r />])[^>]*>`", replace: "`</${tag}[^>]*>`" }],
  run: contract("contract-raw-text-ends-agree-across-readers"),
  expect: /seed 2449225041, case \d+, close .*, readDocument markdown: a script body leaked/,
});
