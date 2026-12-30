import type { ControlFile } from "../controls.ts";

export const control: ControlFile = ({ contract }) => ({
  id: "dictionary-full-digest",
  plants: "two dictionary hashes with the same prefix select the same delta",
  gotcha: 120,
  mutations: [{ file: "src/worker/lib/dictionary-names.ts", find: "return digest.toHex();", replace: "return digest.toHex().slice(0, 16);" }],
  run: contract("contract-dictionary-names-agree-between-build-and-worker"),
  expect: /different full digests must not select the same delta/,
});
