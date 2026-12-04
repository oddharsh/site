import type { ControlFile } from "../controls.ts";

// One of a group; encodebody-dropped-in-workerd.ts says what the group covers.
export const control: ControlFile = ({ contract }) => ({
  id: "preview-deny-becomes-a-list",
  plants: "preview.ts's default-deny becomes a list of today's POST routes, so tomorrow's route writes production from a preview",
  // Every route the test names today is on the list, so only default-deny
  // itself is missing: the one path the guard has never heard of gets through.
  mutations: [
    {
      file: "src/worker/lib/preview.ts",
      find: "  if (!safeMethod && !SAFE_UNSAFE_METHODS.has(pathname)) {",
      replace: '  if (!safeMethod && ["/book", "/webmention", "/search", "/serendipity/sync"].includes(pathname)) {',
    },
  ],
  run: contract("contract-workers-preview-urls"),
  expect: /POST \/a-route-invented-tomorrow must be refused on a preview/,
});
