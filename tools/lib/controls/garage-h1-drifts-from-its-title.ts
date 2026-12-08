import type { ControlFile } from "../controls.ts";

export const control: ControlFile = (_kit) => ({
  id: "garage-h1-drifts-from-its-title",
  plants: "a hand-written Garage page's h1 says something other than its manifest title",
  mutations: [
    {
      file: "src/pages/garage/wire.html",
      find: "<h1>Can a no-build site justify taking on its first build step?</h1>",
      replace: "<h1>Bytes on the wire</h1>",
    },
  ],
  run: ["bun", "tools/check-page-contracts.ts"],
  expect: /\/garage\/wire: the h1 says "Bytes on the wire" where site-manifest\.json says/,
});
