import type { ControlFile } from "../controls.ts";

export const control: ControlFile = ({ contract }) => ({
  id: "histogram-decoder-reads-absolute-levels",
  plants: "unpackHistogram reads each wire character as an absolute level, as build.ts's private copy did after the encoder moved to modulo deltas",
  mutations: [{ file: "tools/photos/build-histogram-index.ts", find: "const level = (previous + wire) % HIST_LEVELS;", replace: "const level = wire;" }],
  run: contract("contract-histogram-packing-round-trips"),
  expect: /seed 4107535107, case 0: unpack\(pack\(h\)\) is not h at 64 levels/,
});
