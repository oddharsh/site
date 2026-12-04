import type { ControlFile } from "../controls.ts";

export const control: ControlFile = ({ contract }) => ({
  id: "jsonc-strips-a-comma-inside-a-string",
  plants: "parseJsonc's trailing-comma pass stops skipping strings, as the reader before b25e4c80 did, so a config value holding ,] loses its comma",
  mutations: [{ file: "tools/lib/jsonc.ts", find: 'json.replace(/"(?:\\\\[\\s\\S]|[^"\\\\])*"|,(\\s*[}\\]])/g', replace: "json.replace(/,(\\s*[}\\]])/g" }],
  run: contract("contract-jsonc-reads-any-commented-value"),
  expect: /seed 2992524416, case 26: /,
});
