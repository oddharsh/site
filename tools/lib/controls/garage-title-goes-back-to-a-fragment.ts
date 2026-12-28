import type { ControlFile } from "../controls.ts";

export const control: ControlFile = (_kit) => ({
  id: "garage-title-goes-back-to-a-fragment",
  plants: "a Garage title in site-manifest.json goes back to a colon fragment",
  mutations: [
    {
      file: "config/site-manifest.json",
      find: `"title": "Can chunkwise caching help content load more lazily?",`,
      replace: `"title": "Ranges: chunk by chunk",`,
    },
  ],
  run: ["bun", "tools/check-page-contracts.ts"],
  expect: /\/garage\/ranges: the title has a colon: Ranges: chunk by chunk/,
});
