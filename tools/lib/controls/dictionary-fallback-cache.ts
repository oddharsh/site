import type { ControlFile } from "../controls.ts";

export const control: ControlFile = ({ contract }) => ({
  id: "dictionary-fallback-cache",
  plants: "an unknown dictionary fallback can fill the CDN cache with duplicate variants",
  gotcha: 120,
  mutations: [
    { file: "src/worker/lib/assets.ts", find: 'headers.set("cdn-cache-control", "no-store")', replace: 'headers.set("cdn-cache-control", "public")' },
  ],
  run: contract("contract-dictionary-fallbacks-keep-caches-safe"),
  expect: /unknown dictionary must not create a CDN cache variant/,
});
