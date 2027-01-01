import type { ControlFile } from "../controls.ts";

export const control: ControlFile = ({ contract }) => ({
  id: "served-gate-skips-on-no-answer",
  plants: "validate runs only when the served-output gate answered, so a gate that crashes skips the required check to green",
  gotcha: 147,
  mutations: [
    {
      file: ".github/workflows/ci.yml",
      find: "    name: validate\n    needs: served\n    if: ${{ !cancelled() && !contains(needs.served.outputs.skip, ',validate,') }}\n",
      replace:
        "    name: validate\n    needs: served\n    if: ${{ !cancelled() && needs.served.outputs.skip != '' && !contains(needs.served.outputs.skip, ',validate,') }}\n",
    },
  ],
  run: contract("contract-ci-skips-only-what-serves-the-same-bytes"),
  expect: /validate must run when the gate has no output/,
});
