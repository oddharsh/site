import type { ControlFile } from "../controls.ts";

export const control: ControlFile = ({ contract }) => ({
  id: "dictionary-empty-delta",
  plants: "an empty delta response is labeled dcz",
  gotcha: 120,
  mutations: [
    {
      file: "src/worker/lib/assets.ts",
      find: 'response.ok && response.body !== null && response.headers.get("content-length") !== "0" && !response.headers.has("content-encoding")',
      replace: 'response.ok && !response.headers.has("content-encoding")',
    },
  ],
  run: contract("contract-dictionary-fallbacks-keep-caches-safe"),
  expect: /empty delta must fall back/,
});
