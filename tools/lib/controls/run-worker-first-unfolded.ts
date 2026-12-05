import type { ControlFile } from "../controls.ts";

// One of a group; encodebody-dropped-in-workerd.ts says what the group covers.
export const control: ControlFile = ({ contract }) => ({
  id: "run-worker-first-unfolded",
  plants: "the route list stops honoring folds, so every exact route claims its own row and the allowlist passes wrangler's 100",
  gotcha: 26,
  mutations: [
    {
      file: "src/worker/routes.ts",
      find: "const claimsOf = (r: ExactRoute) => r.claim ?? [r.path];",
      replace: "const claimsOf = (r: ExactRoute) => [r.path];",
    },
  ],
  run: contract("contract-the-route-list-derives-every-route-list"),
  expect: /\d+ rows: wrangler refuses to boot past 100/,
});
