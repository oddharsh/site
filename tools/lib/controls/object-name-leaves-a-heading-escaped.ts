import type { ControlFile } from "../controls.ts";

export const control: ControlFile = ({ contract }) => ({
  id: "object-name-leaves-a-heading-escaped",
  plants:
    "objectNameOf hands the h1 on still escaped, as build step 1g2 did before dacf0178, so the html template escapes it again and /garage/gpt56 prints Sol&apos;s",
  mutations: [{ file: "tools/lib/object-name.ts", find: "return decodeEntities(h1[1]", replace: "return (h1[1]" }],
  run: contract("contract-object-name-decodes-any-heading-once"),
  expect: /seed 3670999416, case 0: /,
});
