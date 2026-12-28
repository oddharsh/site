import type { ControlFile } from "../controls.ts";

// The release-path guards each fail quietly in production: a double-encoded body, a config
// wrangler refuses to boot, a cron that dies at the 51st subrequest, a write
// on a preview URL or a replayed 0-RTT GET.
export const control: ControlFile = ({ contract }) => ({
  id: "encodebody-dropped-in-workerd",
  plants: "security.ts's noindex rebuild stops carrying encodeBody, so a precompressed body is brotli twice",
  gotcha: 13,
  // The noindex carry, not the main one. A Worker-built response is stamped in
  // place after it, so nothing sets the flag again and the html noindex row is
  // the first to see this carry go (the svg row sees it on the image bail).
  mutations: [
    {
      file: "src/worker/lib/security.ts",
      find: '    if (response.headers.has("content-encoding")) init.encodeBody = "manual";\n    response = new Response(response.body, init);',
      replace: "    response = new Response(response.body, init);",
    },
  ],
  run: contract("contract-encodebody-survives-a-rebuild-in-workerd"),
  expect: /the noindex rebuild double-encoded a precompressed body/,
});
