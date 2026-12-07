import type { ControlFile } from "../controls.ts";

export const control: ControlFile = (_kit) => ({
  id: "garage-title-goes-back-to-a-fragment",
  plants: "a Garage title in site-manifest.json goes back to a comma fragment",
  mutations: [
    {
      file: "config/site-manifest.json",
      find: `"title": "Cloudflare's cache fetches only the chunks a range read touches",`,
      replace: `"title": "Ranges, chunk by chunk",`,
    },
  ],
  run: ["bun", "tools/check-page-contracts.ts"],
  expect: /\/garage\/ranges: the title has a comma: Ranges, chunk by chunk/,
});
