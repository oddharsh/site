import type { ControlFile } from "../controls.ts";

export const control: ControlFile = ({ contract }) => ({
  id: "ssrf-floor-unwraps-only-the-v4-mapped-prefix",
  plants: "the SSRF floor unwraps only ::ffff:0:0/96, so the v4-translated [::ffff:0:a9fe:a9fe] reaches the metadata address",
  mutations: [{ file: "src/worker/lib/public-fetch.ts", find: "if (zeroBefore(4) && groups[4] === 0xffff && groups[5] === 0)", replace: "if (false)" }],
  run: contract("contract-public-fetch-refuses-every-spelling"),
  expect: /seed 8194, case 0: https:\/\/\[::ffff:0:6458:6706\]/,
});
