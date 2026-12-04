import type { ControlFile } from "../controls.ts";

// One of a group; encodebody-dropped-in-workerd.ts says what the group covers.
export const control: ControlFile = ({ contract }) => ({
  id: "encodebody-dropped-at-a-call-site",
  plants: "the same dropped carry, read by the walker that holds every rebuild site in the source to a safe shape",
  gotcha: 13,
  mutations: [
    {
      file: "src/worker/lib/security.ts",
      find: '    if (response.headers.has("content-encoding")) init.encodeBody = "manual";\n    response = new Response(response.body, init);',
      replace: "    response = new Response(response.body, init);",
    },
  ],
  run: contract("contract-the-speculation-ledger"),
  expect: /a Response rebuilt from another response's body with an object init drops encodeBody/,
});
