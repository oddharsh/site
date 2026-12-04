import type { ControlFile } from "../controls.ts";

export const control: ControlFile = ({ contract }) => ({
  id: "lint-typeof-override-drops-a-selector",
  plants: "the typeof exemption's copy of the shape selector drifts from the base list, so exempt files may use the name",
  mutations: [
    {
      // The override's copy is the shape selector that closes its list; the base list's is followed by the typeof one.
      file: "bunfig.toml",
      find: '[name=/shape/i]", message = "Rename this symbol for its domain role; `shape` describes structure rather than ownership." },\n]',
      replace: '[name=/shapeless/i]", message = "Rename this symbol for its domain role; `shape` describes structure rather than ownership." },\n]',
    },
  ],
  run: contract("contract-lint-selectors"),
  expect: /the typeof override no longer restates the other three selectors/,
});
