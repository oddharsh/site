// changed-pages.ts: which manifest pages serve a different document from two
// running Workers. paint:diff and parity:diff read only the changed ones by
// default, so a PR that changes one page doesn't pay for all 80, and
// paint:diff draws its placebo from the unchanged ones. browser:check and
// act:check ask the same of the merge base when lib/browser-pages.ts can't
// place a changed file.
//
// A page counts as changed when its status, its headers (less the ones that
// differ between two boots of one commit) or its body bytes differ. An /a/ URL
// names its bytes, so a changed stylesheet or script changes every document
// that links it. Replayed over 60 merges on 2026-11-17, hashing the document
// alone and hashing it with every same-origin URL it names picked the same
// pages every time.
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

// /rn answers 302 to Spotify, so there is no page of ours to measure.
const OFFSITE = new Set(["/rn"]);
/**
 * Headers that differ between two boots of one commit. A boot rebuilds .build/,
 * and the local asset server's ETag moved with the file, not its bytes: 71 of
 * 77 pages differed on etag alone across two Miniflare boots on 2026-11-17.
 * Neither header changes what a browser renders.
 */
const VOLATILE = new Set(["date", "etag"]);

async function documentHash(url: string): Promise<string> {
  const res = await fetch(url, { headers: { "sec-fetch-dest": "document" }, redirect: "manual" });
  const headers = [...res.headers].filter(([name]) => !VOLATILE.has(name)).sort(([x], [y]) => x.localeCompare(y));
  return createHash("sha256")
    .update(JSON.stringify([res.status, headers]))
    .update(new Uint8Array(await res.arrayBuffer()))
    .digest("hex");
}

/** Whether `path` serves the same status, headers and body from `base` and `head`. */
export async function servesSameDocument(base: string, head: string, path: string): Promise<boolean> {
  return (await documentHash(base + path)) === (await documentHash(head + path));
}

/** Every page in `manifestPath`, split by whether its document differs between `base` and `head`, in manifest order. */
export async function comparePages(base: string, head: string, manifestPath: string): Promise<{ changed: string[]; unchanged: string[] }> {
  const manifest: { surfaces: { path: string }[] } = JSON.parse(readFileSync(manifestPath, "utf8"));
  const changed: string[] = [];
  const unchanged: string[] = [];
  for (const { path } of manifest.surfaces) {
    if (OFFSITE.has(path)) continue;
    ((await servesSameDocument(base, head, path)) ? unchanged : changed).push(path);
  }
  return { changed, unchanged };
}

/**
 * What a checkout's boot (workerd-boot.ts) reads to answer a request, relative
 * to the checkout, once its build has run: the Worker bundle cf uploads, the
 * sources it was built from and the assets (no staged import leaves .build/,
 * checked 2026-12-06), the site config and the module that reads it, the
 * Counter Worker beside it, and the lockfile that picks workerd.
 * .build/phases.json is left out: it records the build's own timings. Add a
 * path here when workerd-boot.ts starts reading one, or the skip in
 * paint-diff.ts will call a served change identical (gotcha 129).
 */
export const SERVED = [
  ".build/worker",
  ".build/public",
  ".build/src",
  ".build/cal",
  ".build/serendipity",
  "cloudflare.config.ts",
  "counter/cloudflare.config.ts",
  "tools/lib/site-config.ts",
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

/** The remote rows themselves and the job that probes them: a change here moves the probe, not a served byte. */
const PROBE = new Set(["tools/verify-routes.ts", "tools/check-routes-preview.ts", ".github/workflows/ci.yml"]);

/**
 * Why routes:check:remote must probe a pull request's preview, or null when it
 * has nothing to read there: every served byte matches the merge base, so the
 * preview runs what production runs, and the diff leaves the rows alone. Added
 * 2026-12-07, when the job's first three runs spent 47 to 387 s polling for
 * the Workers Builds check before probing.
 */
export function probeReason(changed: readonly string[], identical: boolean): string | null {
  const own = changed.find((f) => PROBE.has(f));
  if (own) return `${own} changed, which moves the probe itself`;
  return identical ? null : "the merge serves bytes its base doesn't";
}

/**
 * Whether a failed verify-routes run looks like a preview still starting up:
 * at least 1 hard failure, and every one a 5xx. On 2026-12-19 the previews for
 * #2331 and #2332 answered Cloudflare's 1101 "Worker threw exception" (a 500)
 * on every remote row for several minutes after Workers Builds named their URLs,
 * then 200 with no new deploy. A 404, a wrong content type or a missing marker
 * is a real answer from a running version, so any of those reads as settled.
 */
export function stillStarting(oracleOutput: string): boolean {
  const fails = oracleOutput.split("\n").filter((line) => line.startsWith("FAIL "));
  return fails.length > 0 && fails.every((line) => /^FAIL\s+5\d\d\s/.test(line));
}
