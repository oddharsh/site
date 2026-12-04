import type { ControlFile } from "../controls.ts";

// One of a group; encodebody-dropped-in-workerd.ts says what the group covers.
export const control: ControlFile = ({ contract }) => ({
  id: "deploy-direct-loses-provision-pin",
  plants: "package.json's deploy:direct drops --x-provision=false, the owner's break-glass publish",
  mutations: [
    {
      file: "package.json",
      find: '"deploy:direct": "wrangler deploy --x-new-config --x-provision=false --x-auto-create=false --strict",',
      replace: '"deploy:direct": "wrangler deploy --x-new-config --x-auto-create=false --strict",',
    },
  ],
  run: contract("contract-infra-check-compares-declared-against-observed"),
  expect: /package\.json scripts\.deploy:direct publishes without --x-provision=false/,
});
