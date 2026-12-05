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
import { readFileSync } from "node:fs";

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
