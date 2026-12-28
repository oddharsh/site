import type { ControlFile } from "../controls.ts";

export const control: ControlFile = ({ contract }) => ({
  id: "dictionary-shell-fallback-encoding",
  plants: "the shell identity fallback double-encodes an already compressed response",
  mutations: [{ file: "src/worker/lib/assets.ts", find: 'if (response.headers.has("content-encoding")) init.encodeBody = "manual";', replace: "" }],
  run: contract("contract-encodebody-survives-a-rebuild-in-workerd"),
  expect: /shell identity fallback double-encoded an already compressed response/,
});
