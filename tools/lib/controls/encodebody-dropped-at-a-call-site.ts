import type { ControlFile } from "../controls.ts";

// One of a group; encodebody-dropped-in-workerd.ts says what the group covers.
export const control: ControlFile = ({ contract }) => ({
  id: "encodebody-dropped-at-a-call-site",
  plants:
    "security.ts rebuilds a response from an object init, which drops encodeBody, read by the walker that holds every rebuild site in the source to a safe shape",
  gotcha: 13,
  mutations: [
    {
      file: "src/worker/lib/security.ts",
      find: "response = new Response(response.body, response);\n  const { headers }",
      replace: "response = new Response(response.body, { status: response.status, headers: response.headers });\n  const { headers }",
    },
  ],
  run: contract("contract-the-speculation-ledger"),
  expect: /a Response rebuilt from another response's body with an object init drops encodeBody/,
});
