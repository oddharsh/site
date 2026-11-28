// changed-pages.ts: the manifest pages whose served document differs between
// two running Workers. paint:diff and parity:diff read only these by default,
// so a PR that changes one page doesn't pay for all 80.
//
// A page counts as changed when its status, its headers (less the ones that
// differ between two boots of one commit) or its body bytes differ. An /a/ URL
// names its bytes, so a changed stylesheet or script changes every document
// that links it (served-pages.ts has the replay).
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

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

/** Every page in `manifestPath` whose document differs between `base` and `head`, in manifest order. */
export async function changedPages(base: string, head: string, manifestPath: string): Promise<string[]> {
  const manifest: { surfaces: { path: string }[] } = JSON.parse(readFileSync(manifestPath, "utf8"));
  const changed: string[] = [];
  for (const { path } of manifest.surfaces) {
    if (OFFSITE.has(path)) continue;
    if ((await documentHash(base + path)) !== (await documentHash(head + path))) changed.push(path);
  }
  return changed;
}
