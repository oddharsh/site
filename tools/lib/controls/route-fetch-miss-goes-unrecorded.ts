import type { ControlFile } from "../controls.ts";

export const control: ControlFile = ({ contract }) => ({
  id: "route-fetch-miss-goes-unrecorded",
  plants: "routeFetch throws on a miss without recording it, so a probe that swallows the throw passes",
  mutations: [{ file: "tools/lib/fetch-routes.ts", find: "      escaped.push(request.url);\n", replace: "" }],
  run: contract("contract-the-network-tripwire"),
  expect: /the miss was thrown but never recorded/,
});
