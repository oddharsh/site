import type { ControlFile } from "../controls.ts";

export const control: ControlFile = ({ contract }) => ({
  id: "worker-module-imports-cloudflare-workers",
  plants: "a Worker module other than the entrypoint imports cloudflare:workers",
  gotcha: 16,
  mutations: [{ file: "src/worker/lib/control-probe.ts", create: 'import { env } from "cloudflare:workers";\nexport const probe = env;\n' }],
  run: contract("contract-census-never-publishes-a-refused-check"),
  expect: /cloudflare:workers may only be imported where workerd is the only loader/,
});
