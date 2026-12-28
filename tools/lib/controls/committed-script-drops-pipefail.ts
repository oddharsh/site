import type { ControlFile } from "../controls.ts";

export const control: ControlFile = ({ contract }) => ({
  id: "committed-script-drops-pipefail",
  plants: "a committed photo script keeps -e and -u but drops pipefail, so a failed first stage of a pipe reads as success",
  gotcha: 40,
  mutations: [
    {
      file: "tools/photos/bump-version.sh",
      find: "set -euo pipefail",
      replace: "set -eu",
    },
  ],
  run: contract("contract-committed-shell-scripts-fail-loudly"),
  expect: /tools\/photos\/bump-version\.sh \(missing pipefail\)/,
});
