import type { ControlFile } from "../controls.ts";

export const control: ControlFile = ({ contract }) => ({
  id: "webmention-credits-a-link-in-an-inert-region",
  plants: "linksTo scans the raw source, so a link in a comment, <script> or <textarea> verifies a mention (b558b3f4)",
  mutations: [{ file: "src/worker/webmention.ts", find: "for (const m of documentContent(html).matchAll(", replace: "for (const m of String(html).matchAll(" }],
  run: contract("contract-webmention-a-link-is-only-a-rendered-link"),
  expect: /seed 3042489332, case 3:/,
});
