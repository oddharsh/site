// The main thread owns cache entries and all writes. Replay only the misses
// on a separate thread while the main thread renders pages and indexes them.
import { isMainThread, parentPort, Worker, workerData } from "node:worker_threads";
import { replayPick } from "../lib/minify-picks.ts";
import type { Pick } from "../lib/minify-picks.ts";

export type Replay = { pick: Pick; src: string; filename: string; module: boolean };
if (!isMainThread && parentPort) {
  const jobs: Replay[] = workerData;
  parentPort.postMessage(await Promise.all(jobs.map(({ pick, src, filename, module }) => replayPick(pick, src, { filename, module }))));
}
export function replayBatch(jobs: Replay[]): Promise<string[]> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL(import.meta.url), { workerData: jobs });
    worker.once("message", resolve);
    worker.once("error", reject);
    worker.once("exit", (code) => reject(new Error(`script replay exited before returning results (${code})`)));
  });
}
