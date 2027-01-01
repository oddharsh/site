import type { ControlFile } from "../controls.ts";

// The release-path guards each fail quietly in production: a double-encoded body, a config
// wrangler refuses to boot, a cron that dies at the 51st subrequest, a write
// on a preview URL or a replayed 0-RTT GET.
export const control: ControlFile = ({ contract }) => ({
  id: "encodebody-dropped-in-workerd",
  plants: "security.ts's rebuild sets encodeBody by hand, so a body the runtime already decoded goes out plain under content-encoding: br",
  gotcha: 13,
  mutations: [
    {
      file: "src/worker/lib/security.ts",
      find: "response = new Response(response.body, response);\n  const { headers }",
      replace: 'response = new Response(response.body, { status: response.status, headers: response.headers, encodeBody: "manual" });\n  const { headers }',
    },
  ],
  run: contract("contract-encodebody-survives-a-rebuild-in-workerd"),
  expect: /through-a-binding: withSecurityHeaders sent a body its content-encoding doesn't describe/,
});
