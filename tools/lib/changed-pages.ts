// changed-pages.ts: which manifest pages serve a different document from two
// running Workers. paint:diff and parity:diff read only the changed ones by
// default, so a PR that changes one page doesn't pay for all 80, and
// paint:diff draws its placebo from the unchanged ones.
//
// A page counts as changed when its status, its headers (less the ones that
// differ between two boots of one commit) or its body bytes differ. An /a/ URL
// names its bytes, so a changed stylesheet or script changes every document
// that links it (served-pages.ts has the replay).
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

// /rn answers 302 to Spotify, so there is no page of ours to measure.
const OFFSITE = new Set(["/rn"]);
/** Headers that differ between two boots of one commit (served-pages.ts has the measurement). Keep the two lists the same. */
const VOLATILE = new Set(["date", "etag"]);

async function documentHash(url: string): Promise<string> {
  const res = await fetch(url, { headers: { "sec-fetch-dest": "document" }, redirect: "manual" });
  const headers = [...res.headers].filter(([name]) => !VOLATILE.has(name)).sort(([x], [y]) => x.localeCompare(y));
  return createHash("sha256")
    .update(JSON.stringify([res.status, headers]))
    .update(new Uint8Array(await res.arrayBuffer()))
    .digest("hex");
}

/** Every page in `manifestPath`, split by whether its document differs between `base` and `head`, in manifest order. */
export async function comparePages(base: string, head: string, manifestPath: string): Promise<{ changed: string[]; unchanged: string[] }> {
  const manifest: { surfaces: { path: string }[] } = JSON.parse(readFileSync(manifestPath, "utf8"));
  const changed: string[] = [];
  const unchanged: string[] = [];
  for (const { path } of manifest.surfaces) {
    if (OFFSITE.has(path)) continue;
    ((await documentHash(base + path)) === (await documentHash(head + path)) ? unchanged : changed).push(path);
  }
  return { changed, unchanged };
}

/**
 * Everything a checkout's paint-serve boot reads to answer a request, relative
 * to the checkout, once its build has run: the Worker bundle wrangler uploads
 * unbundled, the sources it was built from and the assets (no staged import
 * leaves .build/, checked 2026-12-06), the generated config, the
 * Counter Worker beside it, and the lockfile that picks wrangler and workerd.
 * .build/phases.json is left out: it records the build's own timings. Add a
 * path here when paint-serve.ts starts reading one, or the skip in
 * paint-diff.ts will call a served change identical (gotcha 129).
 */
export const SERVED = [
  ".build/worker",
  ".build/public",
  ".build/src",
  ".build/cal",
  ".build/serendipity",
  ".wrangler.site.local.jsonc",
  "counter/wrangler.jsonc",
  "counter/src",
  "bun.lock",
];

/** One hash over every SERVED file's path and bytes. A missing path hashes as absent, so two checkouts agree only on the same layout. */
export function servedHash(dir: string): string {
  const hash = createHash("sha256");
  for (const top of SERVED) {
    const at = join(dir, top);
    if (!existsSync(at)) {
      hash.update(`absent ${top}\0`);
      continue;
    }
    const files = statSync(at).isDirectory()
      ? readdirSync(at, { recursive: true, encoding: "utf8" })
          .filter((f) => statSync(join(at, f)).isFile())
          .sort()
          .map((f) => join(top, f))
      : [top];
    for (const f of files)
      hash
        .update(`${f}\0`)
        .update(readFileSync(join(dir, f)))
        .update("\0");
  }
  return hash.digest("hex");
}
