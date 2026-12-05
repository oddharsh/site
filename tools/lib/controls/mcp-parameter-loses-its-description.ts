import type { ControlFile } from "../controls.ts";

// One of a group; coffee-availability-answers-503-with-slots.ts says what the group covers.
export const control: ControlFile = ({ contract }) => ({
  id: "mcp-parameter-loses-its-description",
  plants: "an /mcp tool parameter ships with no description, so an agent has to guess what to send",
  mutations: [
    {
      file: "src/worker/lib/tools.ts",
      find: 'limit: { type: "integer", minimum: 1, maximum: 200, description: "maximum events to return; defaults to 50" },',
      replace: 'limit: { type: "integer", minimum: 1, maximum: 200 },',
    },
  ],
  run: contract("contract-mcp-schemas-are-complete"),
  expect: /find_events input\.limit: no description/,
});
