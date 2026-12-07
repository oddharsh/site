import type { ControlFile } from "../controls.ts";

export const control: ControlFile = ({ contract }) => ({
  id: "lint-selector-stops-matching",
  plants: "the no-runtime-typeof selector in bunfig.toml matches `void` instead, so typeof checks lint clean",
  mutations: [{ file: "bunfig.toml", find: `selector = "UnaryExpression[operator='typeof']"`, replace: `selector = "UnaryExpression[operator='void']"` }],
  run: contract("contract-lint-selectors"),
  expect: /an anti-slop selector stopped matching at an ordinary path/,
});
