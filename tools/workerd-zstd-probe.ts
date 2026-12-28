#!/usr/bin/env bun
// bun tools/workerd-zstd-probe.ts
//
// Does the workerd this tree pins honour `zstdCompressSync`'s
// `dictionary` option? It prints one JSON line, `{ none, good, wrong }`, the
// three byte counts the four-line control in lib/bun-pin.ts describes, and
// `interpretZstdProbe` there is what reads it: honoured means the right
// dictionary alone came back smaller.
//
// WHY IT EXISTS. workerd accepts the option and ignores it (measured
// 2026-08-05, gotcha 14), which is why every dcz delta here is built at
// deploy time and the runtime tier that would take another ~25% off the
// non-precompressed pages is parked. cloudflare/workerd#7106 is this
// repository's fix for that; the day it ships in a workerd release,
// this probe shows it, and compat:pin's PR body asks for a run. The failure it is watching for is SILENT in every runtime: a frame
// compressed without the dictionary still decodes against it, so nothing
// throws and the only signal is a byte count that never shrank.
//
// It boots the Worker in bare workerd (lib/workerd-probe.ts), on the binary
// `workerdBin()` resolves for the tree this file sits in. Nothing is written outside a temp directory it removes.

import { askWorkerd } from "./lib/workerd-probe.ts";

const WORKER = `
import { zstdCompressSync } from "node:zlib";
export default {
  fetch() {
    const target = Buffer.from(("export const NAV_SHELL = {taskbar:1,start:1,clock:1};").repeat(400));
    const n = (o) => zstdCompressSync(target, o).length;
    return Response.json({
      none:  n({}),
      good:  n({ dictionary: target.subarray(0, 4096) }),
      wrong: n({ dictionary: Buffer.alloc(4096, 0x78) }),
    });
  },
};
`;

console.log(await askWorkerd(WORKER, { date: "2026-09-01", flags: [] }));
