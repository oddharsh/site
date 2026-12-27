---
name: cache
description: Bust a cached value on aadhar.sh, or overwrite a full-size photo archive in place and move ARCHIVE_VERSION so the Worker's own cache lets go of it. Use on "bust the cache", "clear the track cache", "the old photo still serves", "overwrite the archive", "bump ARCHIVE_VERSION", "purge didn't work".
---

# Bust a cache

These commands write production KV and R2, and nothing stages them: a write serves on the next request. Show the owner the exact commands and get a yes before running any `put` or `delete`. Reads (`kv keys get`, `curl`) are fine to run. Purge Everything and the release ramp are the owner's calls too.

## Clear the track cache

The track cache stores its freshness stamp in the value's KV metadata. Delete
one key to discard both, using the `RN_KV` namespace declared in
[`cloudflare.config.ts`](../../../cloudflare.config.ts):

```bash
NS="3cb8a107c58e47dc9244e75b33401f36"
bun run cf kv keys delete "tracks:<id>" --namespace-id "$NS" --force
```

There is no `tracks:<id>:fresh` key to clear. The old directory-listing indexes
are also retired: `/images/` and `/images/full/` redirect to `/photos`. The
photo index and hashes are bundled with the Worker, so publishing those changes
replaces the manifest without a KV purge.

## Overwrite a full-size archive in place (`ARCHIVE_VERSION`)

`/images/full/<stem>.jpg` names a slot rather than its bytes, and it is cached
three ways: the browser (`immutable`, one year), the CDN, and the Worker's own
`caches.default`. A Cloudflare purge, by URL or Purge Everything, does NOT evict
`caches.default`, so an in-place R2 overwrite stays invisible until the Worker's
cache key moves. `ARCHIVE_VERSION` in `src/worker/lib/const.ts` is that key. The
order, as run on 2026-09-27 for the 208 scan-order rewrites:

1. Upload the new bytes, same key, same content type. `--file` takes an absolute
   path, because `bun run cf` runs from a temp directory:

   ```bash
   bun run cf r2 objects put "<stem>.jpg" --bucket-name aadhar-photos --file </absolute/new.jpg> --content-type image/jpeg
   ```

2. Merge a PR that bumps `ARCHIVE_VERSION` and updates each stem's `size` in
   `src/worker/photo-index.json`, then ramp it to 100%.
3. Purge Everything once, after the ramp, so no request mid-purge re-fills the
   CDN tier from the old version's cache.
4. Verify on the wire. `bun run archive:gate -- --stems <stems>` reads each
   archive's scan order from production, and a bare `curl -sI` should show the
   new `etag` (R2's MD5 of the new bytes).

Browsers that already hold a copy keep it for up to a year. That is harmless
when the rewrite is lossless, as a scan reorder is, and it is the reason to
prefer a new filename over an overwrite whenever the pixels change.
