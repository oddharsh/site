// photos.ts — photo index derivation (1a/1a2), homepage fallback grid bake (1d),
// deploy-time photo/album/bot/trust/OpenAPI generation (1e), and updates/restore (1f).
import { mkdir, readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type * as albumsModule from "../../src/worker/albums.ts";
import { buildPhotoSearchIndex, encodePhotoSearchIndex } from "../../src/worker/lib/photo-search.ts";
import { buildExifIndex, buildImageFingerprints, serializeExifIndex, serializeFingerprints } from "../lib/photo-indexes.ts";
import { unpackHistogram } from "../photos/build-histogram-index.ts";
import type { BuildIO } from "./context.ts";

/** Step 1a + 1a2: derives exif.json, fingerprints.json, photo-search.bin, and images/meta/*.json. */
export async function generatePhotoIndexes(out: string, io: BuildIO): Promise<void> {
  const exif = await buildExifIndex(".");
  const stems = Object.keys(exif);
  if (stems.length < 100) {
    throw new Error(`exif index: only ${stems.length} stems (expected 100+) — is public/images/metadata.json readable and whole?`);
  }
  const hashes = JSON.parse(await readFile("public/images/hashes.json", "utf8")) as Record<string, unknown>;
  const uncovered = Object.keys(hashes).filter((stem) => !exif[stem]);
  if (uncovered.length) {
    throw new Error(
      `exif index: ${uncovered.length} published photo(s) carry no EXIF record: ${uncovered.slice(0, 8).join(", ")}${uncovered.length > 8 ? " …" : ""} — re-run tools/photos/extract-photo-metadata.sh`,
    );
  }
  await io.write(`${out}/public/images/exif.json`, serializeExifIndex(exif));

  const { index, photos, tiers } = await buildImageFingerprints(".");
  if (tiers < 400) {
    throw new Error(`image fingerprints: only ${tiers} tiers digested (expected 400+) — is public/images/hashes.json readable and whole?`);
  }
  await io.write(`${out}/public/images/fingerprints.json`, serializeFingerprints(index));

  const [metadata, alt, semantics] = await Promise.all(
    ["metadata", "alt", "semantics"].map(async (name) => JSON.parse(await readFile(`public/images/${name}.json`, "utf8"))),
  );
  const search = encodePhotoSearchIndex(buildPhotoSearchIndex(metadata, alt, semantics));
  await io.write(`${out}/public/images/photo-search.bin`, search);
  console.log(
    `photo indexes: exif.json ${stems.length} stems, fingerprints.json ${tiers} tiers across ${photos} photos, photo-search.bin ${search.length} bytes`,
  );

  // 1a2: per-photo /images/meta/<stem>.json derived from staged exif.json + histograms.json.
  const stagedExif = JSON.parse(await readFile(`${out}/public/images/exif.json`, "utf8").catch(() => "{}")) as Record<string, Record<string, unknown>>;
  const packed = JSON.parse(await readFile(`${out}/public/images/histograms.json`, "utf8").catch(() => "{}")) as Record<string, string>;
  await mkdir(`${out}/public/images/meta`, { recursive: true });
  const entries = Object.entries(stagedExif);
  await Promise.all(
    entries.map(async ([stem, record]) => {
      const payload: Record<string, unknown> = { ...record };
      const hi = unpackHistogram(packed[stem]);
      if (hi) payload.hi = hi;
      await io.write(`${out}/public/images/meta/${stem}.json`, JSON.stringify(payload));
    }),
  );
  const written = entries.length;
  if (written < 30) throw new Error(`meta twins: only ${written} per-photo files generated — is images/exif.json staged?`);
  console.log(`meta twins: ${written} per-photo files derived from exif.json + histograms.json`);
}

type PhotoEntry = { stem: string; uploaded?: string };
type PhotoGridModule = {
  deterministicTwelve: (pool: PhotoEntry[]) => PhotoEntry[];
  renderPhotoSlots: (photos: PhotoEntry[], altMap: Record<string, string>, opts: { histograms: Record<string, string> }) => string;
};

/** Step 1d: bakes the 12 deterministic fallback tiles and last-modified date into index.html. */
export async function bakeHomepageGrid(
  out: string,
  buildNonce: string,
  io: BuildIO,
  selectTwelve: (grid: PhotoGridModule, pool: PhotoEntry[]) => PhotoEntry[],
): Promise<void> {
  const nonce = `?build=${buildNonce}`;
  const grid = (await import(pathToFileURL(resolve(out, "src/worker/lib/photo-grid.ts")).href + nonce)) as PhotoGridModule;
  const photos = await import(pathToFileURL(resolve(out, "src/worker/photos.ts")).href + nonce);
  const pool = photos.curatedPool(
    photos.derivePhotoPool(
      JSON.parse(await readFile(`${out}/src/worker/photo-index.json`, "utf8")),
      JSON.parse(await readFile(`${out}/public/images/hashes.json`, "utf8")),
    ),
  ) as PhotoEntry[];
  if (!pool.length) throw new Error("homepage bake: the photo pool is empty — the grid fallback would ship as bare frames");
  const [altMap, histograms] = await Promise.all([
    readFile(`${out}/public/images/alt.json`, "utf8")
      .then((s) => JSON.parse(s) as Record<string, string>)
      .catch((): Record<string, string> => ({})),
    readFile(`${out}/public/images/histograms.json`, "utf8")
      .then((s) => JSON.parse(s) as Record<string, string>)
      .catch((): Record<string, string> => ({})),
  ]);
  const twelve = selectTwelve(grid, pool);
  if (twelve.length !== 12) throw new Error(`homepage bake: expected 12 fallback tiles, pool yielded ${twelve.length}`);
  const histed = twelve.filter((p) => histograms[p.stem]).length;
  if (histed !== 12)
    throw new Error(`homepage bake: ${histed} of 12 baked tiles carry a histogram — run bun run photos or bun tools/photos/build-histogram-index.ts`);
  const slots = grid.renderPhotoSlots(twelve, altMap, { histograms });

  let html = await readFile(`${out}/public/index.html`, "utf8");
  const section = /(<section class="photos"[^>]*>)([\s\S]*?)(<\/section>)/;
  if (!section.test(html)) throw new Error('homepage bake: no <section class="photos"> to fill — did the grid markup move?');
  html = html.replace(section, (_m, open: string, _inner: string, close: string) => open + slots + close);

  let newest = 0;
  for (const p of pool) {
    const t = p.uploaded ? Date.parse(p.uploaded) : NaN;
    if (!Number.isNaN(t) && t > newest) newest = t;
  }
  if (newest > 0) {
    const d = new Date(newest);
    const iso = d.toISOString().slice(0, 10);
    const shown = d.toLocaleDateString("en-US", { year: "numeric", month: "long", day: "numeric", timeZone: "UTC" });
    html = html.replace(/<time datetime="([^"]*)"[^>]*>([^<]*)<\/time>/, (m, floor: string) => (iso >= floor ? `<time datetime="${iso}">${shown}</time>` : m));
  }
  await io.write(`${out}/public/index.html`, html);
  console.log(`homepage bake: 12 deterministic fallback tiles + last-modified ${new Date(newest).toISOString().slice(0, 10)}`);
}

/** Step 1e: renders /photos, albums, /images/manifest.json, /sitemap-images.xml, /bot, /openapi.json, and trust pages. */
export async function generatePhotoAndTrustPages(out: string, buildNonce: string, io: BuildIO): Promise<void> {
  const nonce = `?build=${buildNonce}`;
  const [photos, bot, trust, publicApi, albums] = await Promise.all([
    import(pathToFileURL(resolve(out, "src/worker/photos.ts")).href + nonce),
    import(pathToFileURL(resolve(out, "src/worker/bot.ts")).href + nonce),
    import(pathToFileURL(resolve(out, "src/worker/trust.ts")).href + nonce),
    import(pathToFileURL(resolve(out, "src/worker/lib/openapi.ts")).href + nonce),
    import(pathToFileURL(resolve(out, "src/worker/albums.ts")).href + nonce) as Promise<typeof albumsModule>,
  ]);

  const pool = photos.derivePhotoPool(
    JSON.parse(await readFile(`${out}/src/worker/photo-index.json`, "utf8")),
    JSON.parse(await readFile(`${out}/public/images/hashes.json`, "utf8")),
  );
  if (!pool.length) throw new Error("photos page: the pool is empty — the contact sheet would ship with no tiles");
  const altMap = JSON.parse(await readFile(`${out}/public/images/alt.json`, "utf8").catch(() => "{}"));

  const photosHtml = await photos.renderPhotosPage(pool, altMap).text();
  if (!photosHtml.includes('class="ph"')) throw new Error("photos page: rendered document has no tiles — did the markup move?");
  await io.write(`${out}/public/photos.html`, photosHtml);
  await io.write(`${out}/public/images/manifest.json`, photos.imagesManifestJson(pool));

  const { ALBUMS, albumPath } = albums;
  const albumSizes: string[] = [];
  for (const album of Object.values(ALBUMS)) {
    const response = photos.renderAlbumPage(album, pool, altMap);
    if (response.status !== 200)
      throw new Error(
        `album page ${albumPath(album)}: no photo in the pool carries album "${album.slug}" — run add-photos.sh with ALBUM=${album.slug}, or remove the registry entry`,
      );
    const html = await response.text();
    if (!html.includes('class="ph"')) throw new Error(`album page ${albumPath(album)}: rendered document has no tiles — did the markup move?`);
    await io.write(`${out}/public${albumPath(album)}.html`, html);
    albumSizes.push(`${albumPath(album)}.html ${html.length}B (${photos.albumPool(pool, album).length} tiles)`);
  }

  const imageSitemap = photos.imageSitemapXml(pool, Object.values(ALBUMS));
  const imageCount = (imageSitemap.match(/<image:image>/g) || []).length;
  if (imageCount < 100) throw new Error(`sitemap-images.xml: only ${imageCount} images from a pool of ${pool.length}`);
  await io.write(`${out}/public/sitemap-images.xml`, imageSitemap);

  const botHtml = await bot.renderBotPage().text();
  if (!botHtml.includes("AadharshBot")) throw new Error("bot page: rendered document does not name the crawler — did the copy move?");
  await io.write(`${out}/public/bot.html`, botHtml);

  const spec = publicApi.openApiDocument();
  if (Object.keys(spec.paths).length < 10) throw new Error(`openapi.json: only ${Object.keys(spec.paths).length} paths described`);
  await io.write(`${out}/public${publicApi.OPENAPI_PATH}`, `${JSON.stringify(spec, null, 2)}\n`);

  const trustSizes: string[] = [];
  for (const [name, render, marker] of [
    ["about", trust.renderAboutPage, "Archetype"],
    ["now", trust.renderNowPage, trust.nowPageRecord().day],
    ["contact", trust.renderContactPage, trust.CONTACT_EMAIL],
    ["privacy", trust.renderPrivacyPage, "serendipity-uid"],
    ["developers", trust.renderDevelopersPage, "/openapi.json"],
  ] as const) {
    const pageHtml = await render().text();
    if (!pageHtml.includes(marker)) throw new Error(`${name} page: rendered document does not mention ${marker} — did the copy move?`);
    await io.write(`${out}/public/${name}.html`, pageHtml);
    trustSizes.push(`${name}.html ${pageHtml.length}B`);
  }

  console.log(
    `pages(gen): photos.html ${photosHtml.length}B (${photos.curatedPool(pool).length} tiles), ${albumSizes.join(", ")}${albumSizes.length ? ", " : ""}bot.html ${botHtml.length}B, ${trustSizes.join(", ")}, sitemap-images.xml ${imageCount} images`,
  );
}

/** Step 1f: renders /updates and /restore from checkpoints.json. */
export async function generateUpdatesAndRestorePages(out: string, buildNonce: string, io: BuildIO): Promise<void> {
  const nonce = `?build=${buildNonce}`;
  const updates = await import(pathToFileURL(resolve(out, "src/worker/updates.ts")).href + nonce);
  const points = JSON.parse(await readFile(`${out}/src/worker/checkpoints.json`, "utf8")) as Array<{ version: string }>;
  if (!points.length) throw new Error("updates/restore: the checkpoint projection is empty — both pages would ship with no log");
  const cp = { points, state: "ok" };

  const [updatesHtml, restoreHtml] = await Promise.all([(await updates.renderWindowsUpdate(cp)).text(), (await updates.renderSystemRestore(cp)).text()]);
  if (!updatesHtml.includes("wu-tag")) throw new Error("updates page: no changelog rows rendered — did the markup move?");
  if (!restoreHtml.includes("srList")) throw new Error("restore page: no restore-point stage rendered — did the markup move?");
  await Promise.all([io.write(`${out}/public/updates.html`, updatesHtml), io.write(`${out}/public/restore.html`, restoreHtml)]);

  console.log(
    `pages(gen): updates.html ${updatesHtml.length}B, restore.html ${restoreHtml.length}B (${points.length} checkpoints, newest ${points[points.length - 1].version})`,
  );
}
