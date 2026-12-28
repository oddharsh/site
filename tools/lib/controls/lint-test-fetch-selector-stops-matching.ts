import type { ControlFile } from "../controls.ts";

export const control: ControlFile = ({ contract }) => ({
  id: "lint-test-fetch-selector-stops-matching",
  plants: "the hand-assigned fetch selector looks for a misspelled property, so a test that replaces globalThis.fetch lints clean",
  mutations: [{ file: "bunfig.toml", find: "MemberExpression.left[property.name='fetch']", replace: "MemberExpression.left[property.name='fetchx']" }],
  run: contract("contract-lint-selectors"),
  expect: /the hand-assigned fetch selector stopped matching in a test file/,
});
