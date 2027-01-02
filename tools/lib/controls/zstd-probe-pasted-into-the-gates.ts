import type { ControlFile } from "../controls.ts";

export const control: ControlFile = ({ contract }) => ({
  id: "zstd-probe-pasted-into-the-gates",
  plants: "zstdGate runs a probe of its own beside the shared one, and the 2 copies can drift apart",
  mutations: [{ file: "tools/lib/bun-gates.ts", find: '["-e", ZSTD_DICTIONARY_PROBE]', replace: '["-e", "console.log(zstdCompressSync(target).length)"]' }],
  run: contract("contract-the-bun-pin-is-declared-once"),
  expect: /tools\/lib\/bun-gates\.ts re-declares the zstd probe/,
});
