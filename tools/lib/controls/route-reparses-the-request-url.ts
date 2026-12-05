import type { ControlFile } from "../controls.ts";

// One of a group; encodebody-dropped-in-workerd.ts says what the group covers.
export const control: ControlFile = ({ contract }) => ({
  id: "route-reparses-the-request-url",
  plants: "serveWorkerRequest parses request.url again instead of taking the URL the entry already parsed",
  mutations: [
    {
      file: "src/worker/dispatch.ts",
      find: "    // Read before routing: handlers get this same URL object and may rewrite it\n",
      replace: "    url = new URL(request.url);\n    // Read before routing: handlers get this same URL object and may rewrite it\n",
    },
  ],
  run: contract("contract-the-dispatch-pipeline"),
  expect: /a request handed its URL is not parsed again on the way to its handler/,
});
