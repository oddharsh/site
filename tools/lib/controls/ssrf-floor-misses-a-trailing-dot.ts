import type { ControlFile } from "../controls.ts";

export const control: ControlFile = ({ contract }) => ({
  id: "ssrf-floor-misses-a-trailing-dot",
  plants: "the SSRF floor compares a host before stripping its trailing dot, so printer.local. passes where printer.local is refused",
  mutations: [{ file: "src/worker/lib/public-fetch.ts", find: '    .replace(/\\.$/, "");', replace: "    ;" }],
  run: contract("contract-public-fetch-refuses-every-spelling"),
  expect: /seed 1243210757, case \d+: https:\/\/\S+\.(:443)?\//,
});
