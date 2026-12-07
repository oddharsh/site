import type { ControlFile } from "../controls.ts";

// One of a group; encodebody-dropped-in-workerd.ts says what the group covers.
export const control: ControlFile = (_kit) => ({
  id: "workerd-serve-cross-script-unbound",
  plants: "the capnp rerun loses the site's COUNTER binding to aadhar-counter, so the GAPS rows would pass as gaps while failing for real",
  mutations: [
    {
      file: "tools/lib/workerd-serve.ts",
      find: 'bindings = [${[...vars, ...kv, ...objects].join(", ")}]))',
      replace: 'bindings = [${[...vars, ...kv].join(", ")}]))',
    },
  ],
  run: ["sh", "-c", "bun run perf-budget && bun run routes:check:workerd"],
  expect: /FAIL +\/coffee\/pick +<- fails with its owning Workers beside the site/,
});
