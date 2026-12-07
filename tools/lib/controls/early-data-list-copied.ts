import type { ControlFile } from "../controls.ts";

// One of a group; encodebody-dropped-in-workerd.ts says what the group covers.
export const control: ControlFile = ({ contract }) => ({
  id: "early-data-list-copied",
  plants: "early-data.ts keeps its own copy of the GET-write list, which misses the route added after it (/ledger/prefetch)",
  mutations: [
    {
      file: "src/worker/lib/early-data.ts",
      find: "  if (!PREVIEW_GET_WRITES.has(pathname)) return null;",
      replace: '  if (!new Set(["/hit", "/webmention/approve", "/webmention/decline", "/coffee/approve", "/coffee/decline"]).has(pathname)) return null;',
    },
  ],
  run: contract("contract-early-data-and-the-speculation-readback"),
  expect: /\/ledger\/prefetch in early data must be refused/,
});
