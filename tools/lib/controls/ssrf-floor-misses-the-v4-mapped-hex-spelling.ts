import type { ControlFile } from "../controls.ts";

export const control: ControlFile = ({ contract }) => ({
  id: "ssrf-floor-misses-the-v4-mapped-hex-spelling",
  plants: "the SSRF floor reads only the dotted spelling of a v4-mapped address, so [::ffff:a9fe:a9fe] (what new URL() makes of the metadata address) passes",
  mutations: [{ file: "src/worker/lib/public-fetch.ts", find: "if (zeroBefore(5) && groups[5] === 0xffff)", replace: "if (false)" }],
  run: contract("contract-public-fetch-refuses-every-spelling"),
  expect: /seed 1098915573, case 0: https:\/\/\[::ffff:192\.168\.96\.202\]/,
});
