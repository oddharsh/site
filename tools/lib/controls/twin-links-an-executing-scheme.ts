import type { ControlFile } from "../controls.ts";

export const control: ControlFile = ({ contract }) => ({
  id: "twin-links-an-executing-scheme",
  plants: "readDocument drops only an href that starts with the bytes javascript:, so data:, vbscript: and DaTa: reach a twin as links (3531a06b)",
  mutations: [{ file: "tools/lib/html-to-md.ts", find: "executesRatherThanAddresses(href)) {", replace: 'href.startsWith("javascript:")) {' }],
  run: contract("contract-twins-never-link-an-executing-scheme"),
  expect: /seed 892444779, case 0, markdown: /,
});
