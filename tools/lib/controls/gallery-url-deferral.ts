import type { ControlFile } from "../controls.ts";

export const control: ControlFile = ({ contract }) => ({
  id: "gallery-url-deferral",
  plants: "every gallery tile exposes its URL to the preload scanner",
  mutations: [{ file: "src/worker/photos.ts", find: "const INITIAL_TILES = 12;", replace: "const INITIAL_TILES = Infinity;" }],
  run: contract("contract-gallery-images-select-existing-tiers"),
  expect: /offscreen tiles must expose no URL to the preload scanner/,
});
