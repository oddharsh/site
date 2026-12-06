import type { ControlFile } from "../controls.ts";

// One of a group; encodebody-dropped-in-workerd.ts says what the group covers.
export const control: ControlFile = ({ contract }) => ({
  id: "deploy-direct-loses-provision-pin",
  plants: "package.json's deploy:direct drops --provision=false, the owner's break-glass publish",
  mutations: [
    {
      file: "package.json",
      find: '"deploy:direct": "BUILD_CACHE=0 bun tools/build.ts && bun tools/lib/build-output.ts && cf deploy --prebuilt --provision=false",',
      replace: '"deploy:direct": "BUILD_CACHE=0 bun tools/build.ts && bun tools/lib/build-output.ts && cf deploy --prebuilt",',
    },
  ],
  run: contract("contract-infra-check-compares-declared-against-observed"),
  expect: /package\.json scripts\.deploy:direct publishes without --provision=false/,
});
