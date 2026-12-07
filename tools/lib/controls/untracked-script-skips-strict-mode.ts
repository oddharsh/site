import type { ControlFile } from "../controls.ts";

// Gotcha 91: a new file before `git add`. Each of the five untracked-* controls leaves its file untracked, so
// it proves the local run sees what CI will see once the file is committed.
// On 2026-10-29 one plant per converted scan (22) read BLIND 19 times on the
// tree before the sweep (the bidi scan already read untracked files, and two
// baselines could not run there) and CAUGHT 22 times after it. Five stay.
export const control: ControlFile = ({ contract }) => ({
  id: "untracked-script-skips-strict-mode",
  plants: "a new shell script, not yet added, without set -euo pipefail",
  gotcha: 91,
  mutations: [{ file: "tools/control-probe.sh", create: "#!/bin/sh\necho probe\n", untracked: true }],
  run: contract("contract-committed-shell-scripts-fail-loudly"),
  expect: /tools\/control-probe\.sh \(missing e, u, pipefail\)/,
});
