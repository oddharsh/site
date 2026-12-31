---
name: photos
description: Add, remove or re-encode photos on aadhar.sh, declare a photo album, refresh EXIF metadata or alt text, or replace a homepage car photo. Use on "add these photos", "ingest this folder", "new album", "remove this photo", "re-encode the thumbnails", "regenerate the EXIF", "backfill captions", "swap the singer photo". Runs on the owner's Mac: it needs macOS sips, the source drive, R2 upload access and the native encoders in docs/MAINTENANCE.md's local setup.
---

# Photos

Republishing or re-rendering photos that are already live goes through the [Remote photo pipeline](../../../docs/MAINTENANCE.md#remote-image-pipeline) workflow, not this skill. This skill is the local path: fresh photos, albums, and recovery when the workflow is down. [PHOTO-PIPELINE.md](../../../docs/PHOTO-PIPELINE.md) owns the artifact contracts.

Before the first run on a machine, `bun run tools:check` reports any encoder missing from the [local setup](../../../docs/MAINTENANCE.md#local-fallback-setup). A cloud session can't run this: it has no source drive and no R2 credential, so say so and stop.

## Add photos

Use the [local setup](../../../docs/MAINTENANCE.md#local-fallback-setup), R2 upload access, and the Workers AI caption credential
under [Generate AI alt text](#generate-ai-alt-text-for-the-grid).

```bash
bun run derive:check                  # stop on unrelated stale artifacts first
bun run photos "/path/to/photo.HIF"   # accepts multiple files or directories
# After photos:check succeeds, record the four regenerated photo derivations:
for id in images/hashes images/histograms images/alt images/semantics; do
  bun run derive:check -- --lock --only "$id"
done
bun run derive:check
```

Review the tiers, photo index, metadata, captions, search terms, and derivation
locks in a PR. Release through the [normal promotion and ramp](../../../docs/MAINTENANCE.md#cicd-release-path).
The full-resolution R2 upload happens during ingestion; the grid entry appears
when the Worker containing its index entry receives traffic.

JPG sources are copied for upload. A HEIF/HIF uses its same-folder JPEG companion
if present, or produces a q100 JPEG export. Input selection rejects ambiguous
stems before encoding; see the [selection rules](../../../docs/PHOTO-PIPELINE.md#local-input-selection).
The original camera files remain on the source drive.
[PHOTO-PIPELINE.md](../../../docs/PHOTO-PIPELINE.md#artifact-contract) describes the four
thumbnail tiers and committed records.

To remove a photo, remove its index entry, hash entry, tiers, metadata, caption,
histogram, and search terms together, then verify the artifact graph. Delete its
R2 object separately only if the full-resolution copy should also be removed.

## Add an album (photos that stay out of the homepage draw)

An album is a set of photos published at its own page and kept out of the
homepage's random twelve and the `/photos` sheet. The machine surfaces
(`/images/manifest.json`, `/photos/query.json`, the Run palette) still see every
photo. Two flags on the same command:

```bash
# 1. declare the album: slug, title, lede, description
$EDITOR src/worker/albums.ts
# 2. register the page: path "/<slug>", section "photos", then project it
$EDITOR config/site-manifest.json && bun run gen:manifest
#    plus one Run-palette row in src/client/nav-run.ts, a sitemap.xml <url>,
#    "/<slug>" and "/<slug>/" in cloudflare.config.ts runWorkerFirst (gotcha 26:
#    each album costs two rows), and a row in tools/verify-routes.ts
# 3. ingest with the flags
ALBUM=<slug> HEIF=1 bun run photos "/path/to/folder/"
```

`ALBUM=` stamps `album` on every index entry the run writes. `HEIF=1` uploads
each HEIF source to R2 beside its JPEG export, under the source's own filename,
and records the key as `heif`; the album page then offers both formats per tile
with `download` links. A JPEG-only source gets a JPEG link alone. Both are off
by default, so a plain `bun run photos` behaves exactly as it always has: the
HEIF stays local and the photo joins the site-wide pool.

`build.ts` step 1e renders `/<slug>.html` at deploy from the same pool `/photos`
uses and FAILS the build on an album with no members, so declare the album and
run the pipeline in the same PR. `check-photo-pipeline.ts` refuses an `album`
the registry does not declare and a `heif` key that is not the stem's own.
The `aadhar-photos` bucket has to stay inside R2's 10 GB free tier once every
JPEG original has its JPEG XL twin, so count an album's R2 cost before adding
it: each photo is its JPEG original, about 0.92x that again as a twin, and its
HEIF if one goes up.

## Regenerate just the EXIF metadata (photos already uploaded)
```bash
./tools/photos/extract-photo-metadata.sh "/path/to/sooc-originals"
```
The normal remote equivalent is the `refresh-metadata` routine in the Remote
photo pipeline workflow. Local `--merge` mode updates only a selected batch;
the full directory mode rebuilds the metadata index. Extraction also rebakes
and packs histograms. Regenerate search terms and run `photos:check` before
recording the `images/histograms` and `images/semantics` derivations, as the
[workflow](../../../.github/workflows/photo-pipeline.yml) does. Metadata fields may
be null; the tooltip skips absent values.

## Re-encode ALL thumbnails (e.g. a new resolution/quality)

Use the `reencode-thumbnails` remote routine, or run the same stages locally
with the source library available. Hashing alone leaves stale histograms.
The subshell stops on the first failed stage:

```bash
(
  set -euo pipefail
  PHOTO_SOURCE="/path/to/sooc-originals"
  bun run derive:check
  ./tools/photos/reencode-thumbnails.sh "$PHOTO_SOURCE"
  ./tools/photos/hash-thumbnails.sh
  ./tools/photos/extract-photo-metadata.sh --merge "$PHOTO_SOURCE"
  bun tools/photos/gen-photo-semantics.ts
  bun run photos:check
  for id in images/hashes images/histograms images/semantics; do
    bun run derive:check -- --lock --only "$id"
  done
  bun run derive:check
)
```

For a full-library run, confirm the encoder reports `source-missing: 0`;
unavailable stems retain their old tiers. Review the complete artifact diff
before release. Changing tier dimensions also requires updating the consumers;
consult the [photo contract](../../../docs/PHOTO-PIPELINE.md#artifact-contract).

## Add a car reference photo (homepage tooltip)
```bash
./tools/photos/add-car-photo.sh <stem> <input-image>   # homepage: singer | tuthill | hwa-evo | f355; garage: saab-paddan | t50-mule
```
Outputs `public/cars/<stem>.{avif,jpg}` (no EXIF, no R2). If you replace one in place, bump the `?v=` on that car image in the page that links it (`src/pages/index.html`, or `src/pages/garage/index.html` for the garage cars), and commit it with the images in a PR. Merging releases it.

## Generate AI alt text for the grid
`add-photos.sh` already does this in step 6, so a normal add needs nothing here.
Run it by hand to backfill or to retry after a rate limit:
```bash
bun run captions                            # writes public/images/alt.json {stem: alt}
```
Resumable: only fills uncaptioned stems, so a 429 (Workers-AI neuron budget) just means run again later.

**Set a token once and captions work pre-deploy.** With `CLOUDFLARE_API_TOKEN` in
the environment, the script reads the committed `public/i/<stem>.<hash8>.jpg` and
posts those bytes straight to Workers AI, so a photo added seconds ago gets
captioned in the same run. Without one it falls back to handing a stem to
`/garage/cf/caption`, which fetches the thumbnail from production and therefore
only sees photos that are already live.
```bash
export CLOUDFLARE_API_TOKEN=...             # Account · Workers AI · Read
```
`check-photo-pipeline.ts` fails on any stem with no caption, the same way it does
for a missing pixel tier or histogram, so an unlabelled image can't reach a deploy.
