import type { ControlFile } from "../controls.ts";

export const control: ControlFile = ({ contract }) => ({
  id: "static-page-twin-cache-policy",
  plants: "the Access page rule stops matching its precompressed document",
  mutations: [{ file: "public/_headers", find: "/access/index.html*", replace: "/access/never-index.html*" }],
  run: contract("contract-the-speculation-ledger"),
  expect: /access\/index\.html\.br: no _headers rule matches the twin/,
});
