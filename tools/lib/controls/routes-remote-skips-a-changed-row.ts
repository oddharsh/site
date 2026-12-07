import type { ControlFile } from "../controls.ts";

export const control: ControlFile = ({ contract }) => ({
  id: "routes-remote-skips-a-changed-row",
  plants:
    "probeReason() stops reading the rows' own files, so a pull request that edits tools/verify-routes.ts but serves its base's bytes never probes the preview",
  mutations: [
    {
      file: "tools/lib/changed-pages.ts",
      find: "  const own = changed.find((f) => PROBE.includes(f));",
      replace: "  const own = changed.find(() => false);",
    },
  ],
  run: contract("contract-routes-remote-probes-only-a-preview-with-news"),
  expect: /moves the probe itself/,
});
