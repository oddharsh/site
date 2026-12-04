import type { ControlFile } from "../controls.ts";

export const control: ControlFile = ({ contract }) => ({
  id: "mcp-tool-output-goes-untyped",
  plants: "a hosted /mcp tool drops its outputSchema and falls back to an object with no fields",
  mutations: [{ file: "src/worker/mcp.ts", find: '    outputSchema: imageReceiptSchema("inspect", {}),\n', replace: "" }],
  run: contract("contract-mcp-schemas-are-complete"),
  expect: /image_inspect output: an object with no fields/,
});
