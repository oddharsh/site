import type { ControlFile } from "../controls.ts";

// One of a group; encodebody-dropped-in-workerd.ts says what the group covers.
export const control: ControlFile = ({ contract }) => ({
  id: "declared-deploy-loses-provision-pin",
  plants: "infra.json's production deploy_command drops --provision=false, so a deploy may create Cloudflare resources",
  mutations: [
    {
      file: "config/infra.json",
      find: '"deploy_command": "bash .github/deploy-cf.sh deploy --provision=false",',
      replace: '"deploy_command": "bash .github/deploy-cf.sh deploy",',
    },
  ],
  run: contract("contract-infra-check-compares-declared-against-observed"),
  expect: /infra\.json's release\.deploy_command must pin --provision=false/,
});
