import type { ControlFile } from "../controls.ts";

export const control: ControlFile = ({ contract }) => ({
  id: "claim-measurement-expires",
  plants: "a hand-measured claim's record is older than MEASURED_MAX_AGE_DAYS",
  mutations: [
    {
      file: "src/worker/claims.json",
      find: '"check": { "kind": "measured", "on": "2026-07-30", "how": "a cold incognito capture: 133 requests, all to one host" }',
      replace: '"check": { "kind": "measured", "on": "2025-07-30", "how": "a cold incognito capture: 133 requests, all to one host" }',
    },
  ],
  run: contract("contract-every-claim-has-a-fresh-record"),
  expect: /csp-img-src-self-only: verified 2025-07-30, expired 2026-01-26/,
});
