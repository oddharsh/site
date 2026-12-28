import type { ControlFile } from "../controls.ts";

// One of a group; encodebody-dropped-in-workerd.ts says what the group covers.
export const control: ControlFile = ({ contract }) => ({
  id: "serendipity-mcp-batch-cap-dropped",
  plants: "the Serendipity MCP server stops capping a JSON-RPC batch, so one POST starts as many D1 queries as fit in 64 KiB",
  mutations: [
    {
      file: "serendipity/serendipity.ts",
      find: "    const refused = mcpBatchRefusal(payload);\n    if (refused) return respond(refused, 413);\n",
      replace: "",
    },
  ],
  run: contract("contract-both-mcp-servers-speak-one-protocol"),
  expect: /serendipity MCP answers a 16-message batch and refuses a 17-message one/,
});
