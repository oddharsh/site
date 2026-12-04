import type { ControlFile } from "../controls.ts";

export const control: ControlFile = ({ contract }) => ({
  id: "lint-test-timeout-selector-stops-matching",
  plants: "the timeout selector looks for a misspelled key, so a test's raised timeout lints clean",
  mutations: [{ file: "bunfig.toml", find: "Property[key.name=/^(timeout|retry|repeats)$/]", replace: "Property[key.name=/^(timeoutx|retry|repeats)$/]" }],
  run: contract("contract-lint-selectors"),
  expect: /a sleep or timeout selector stopped matching in a test file/,
});
