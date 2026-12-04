import type { ControlFile } from "../controls.ts";

// One of a group; encodebody-dropped-in-workerd.ts says what the group covers.
export const control: ControlFile = ({ contract }) => ({
  id: "declared-deploy-loses-auto-create-pin",
  plants: "infra.json's production deploy_command drops --x-auto-create=false, so a deploy may create Cloudflare resources",
  mutations: [
    {
      file: "config/infra.json",
      find: '"deploy_command": "bash .github/deploy-wrangler.sh deploy --x-provision=false --x-auto-create=false",',
      replace: '"deploy_command": "bash .github/deploy-wrangler.sh deploy --x-provision=false",',
    },
  ],
  run: contract("contract-infra-check-compares-declared-against-observed"),
  expect: /infra\.json's release\.deploy_command must pin --x-auto-create=false/,
});
