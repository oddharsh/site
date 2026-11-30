// serve-checkout.ts: boot another checkout's Worker beside this one's.
//
// paint:diff and parity:diff both read a page from two checkouts side by side.
// Each copies HEAD's tools/paint-serve.ts into the checkout and runs it there,
// so each side is built and served by its own code through the same boot. The
// copy is a dotfile no checkout tracks, removed again by stop().
import { spawn } from "node:child_process";
import { copyFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../..", import.meta.url));
const SERVE_COPY = "tools/.paint-serve.ts";

export type Served = { url: string; stop: () => void };

/** Boots `dir`'s Worker and resolves with its URL; it serves until stop() ends the child's stdin. */
export function serveCheckout(dir: string): Promise<Served> {
  const copy = join(dir, SERVE_COPY);
  copyFileSync(join(root, "tools/paint-serve.ts"), copy);
  const child = spawn("node", [SERVE_COPY], { cwd: dir, stdio: ["pipe", "pipe", "inherit"] });
  const stop = () => {
    child.stdin?.end();
    rmSync(copy, { force: true });
  };
  return new Promise((done, fail) => {
    child.once("exit", (code) => {
      stop();
      fail(new Error(`${dir}: paint-serve exited ${code} before it served`));
    });
    createInterface({ input: child.stdout }).on("line", (line) => {
      if (line.startsWith('{"url"')) done({ url: JSON.parse(line).url, stop });
    });
  });
}
