import type { ControlFile } from "../controls.ts";

export const control: ControlFile = ({ contract }) => ({
  id: "lint-test-sleep-selector-stops-matching",
  plants: "the sleep selector looks for a Promis constructor, so an awaited setTimeout in a test lints clean",
  mutations: [{ file: "bunfig.toml", find: "> :matches(NewExpression[callee.name='Promise']", replace: "> :matches(NewExpression[callee.name='Promis']" }],
  run: contract("contract-lint-selectors"),
  expect: /a sleep or timeout selector stopped matching in a test file/,
});
