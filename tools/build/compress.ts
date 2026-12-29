// compress.ts — shell asset brotli q11 + dictionary deltas (7), page brotli q11 + family &
// per-page dictionary deltas (8), JSON/XML compaction, and static text asset q11 twins.
import { createHash } from "node:crypto";
import { mkdir, readdir, readFile } from "node:fs/promises";
import { brotliDecompressSync } from "node:zlib";
import { minifyJson, minifyXml } from "spokeshave/shave";
import { moveField } from "spokeshave/transport";
import type { Move } from "spokeshave/transport";
import photoFields from "../../config/shave-fields.json";
import type { ShellAsset } from "../../src/worker/lib/dictionary-names.ts";
import { dcbHeader, deltaVariant } from "../../src/worker/lib/dictionary-names.ts";

type PageSnapshot = { slug: string; tag: string; name: string };
import { dictionaryTag, frameDcz } from "../lib/dcz.ts";
import { FAMILY_DICT_DIR, FAMILY_DICT_SIZE, FAMILY_FRESH, FAMILY_REPORT, hash8 } from "../lib/page-family.ts";
import type { FamilyChoice, FamilyReport } from "../lib/page-family.ts";
import { trainFamilyDictionary } from "../lib/family-trainer.ts";
import type { BuildIO, DictionaryJob } from "./context.ts";

export type BrotliQ11 = (bytes: Buffer) => Promise<Buffer>;
export type DictionaryBatch = (jobs: DictionaryJob[]) => Promise<Buffer[]>;

// A DCZ-only client still needs its own variant. When both are offered
// equally the Worker tries DCB first, so only stage it if it wins on wire.
async function writeDcb(io: BuildIO, path: string, frame: Buffer, digest: Buffer, limit: number) {
  const header = dcbHeader(digest);
  if (header.length + frame.length >= limit) return false;
  await io.write(deltaVariant(path, "dcb"), Buffer.concat([header, frame]));
  return true;
}

/** Step 7a: precompresses /a/ shell assets at brotli q11 and returns asset filenames + twin sizes. */
export async function precompressShellAssets(out: string, brotliQ11: BrotliQ11, io: BuildIO): Promise<{ files: string[]; twinSizes: Map<string, number> }> {
  const dir = `${out}/public/a`;
  const files = (await readdir(dir)).filter((f) => /\.(js|css|svg|json|dict)$/.test(f));
  if (!files.length) throw new Error("precompression found no /a/ shell assets — did step 6 stop emitting them?");

  const compressed = await Promise.all(
    files.map(async (f) => {
      const bytes = await readFile(`${dir}/${f}`);
      return { f, bytes, compressedBytes: await brotliQ11(bytes) };
    }),
  );
  const twinSizes = new Map<string, number>();
  const writes = await Promise.all(
    compressed.map(async ({ f, bytes, compressedBytes }) => {
      if (compressedBytes.length >= bytes.length) {
        return { f, bytes, compressedBytes, written: false };
      }
      await io.write(`${dir}/${f}.br`, compressedBytes);
      twinSizes.set(f, compressedBytes.length);
      return { f, bytes, compressedBytes, written: true };
    }),
  );

  let raw = 0;
  let enc = 0;
  for (const { f, bytes, compressedBytes, written } of writes) {
    if (!written) {
      console.log(`precompress: SKIPPED /a/${f} (br ${compressedBytes.length} >= raw ${bytes.length})`);
    } else {
      raw += bytes.length;
      enc += compressedBytes.length;
      console.log(`precompressed: /a/${f} ${bytes.length} -> ${compressedBytes.length} bytes (br q11)`);
    }
  }
  console.log(`precompress: ${(raw / 1024).toFixed(1)}KB -> ${(enc / 1024).toFixed(1)}KB brotli q11 across ${files.length} shell assets`);
  return { files, twinSizes };
}

/** Step 7b: generates /ad/ DCB and DCZ shell deltas against committed dictionaries in src/dict/a-dict. */
export async function generateShellDeltas(
  out: string,
  files: readonly string[],
  twinSizes: ReadonlyMap<string, number>,
  zstdBatch: DictionaryBatch,
  dcbBatch: DictionaryBatch,
  io: BuildIO,
  naming: {
    parseShellAsset: (name: string) => ShellAsset | null;
    shellDeltaName: (asset: Pick<ShellAsset, "base" | "hash8">, tag: string) => string;
  },
): Promise<void> {
  const dir = `${out}/public/a`;
  const dictDir = "src/dict/a-dict";
  const dicts = await readdir(dictDir).catch(() => [] as string[]);
  const shell = files.map(naming.parseShellAsset).filter((a): a is ShellAsset => a !== null);
  const cands = dicts.map(naming.parseShellAsset).filter((d): d is ShellAsset => d !== null);
  if (cands.length) await mkdir(`${out}/public/ad`, { recursive: true });

  const [targetBuffers, dictBuffers] = await Promise.all([
    Promise.all(shell.map((asset) => readFile(`${dir}/${asset.name}`))),
    Promise.all(cands.map((d) => readFile(`${dictDir}/${d.name}`))),
  ]);

  const pairs: Array<{ asset: ShellAsset; d: ShellAsset; bytes: Buffer; dictionary: Buffer }> = [];
  for (const [si, asset] of shell.entries()) {
    const targetBytes = targetBuffers[si];
    for (const [ci, d] of cands.entries()) {
      if (d.base !== asset.base || d.ext !== asset.ext) continue;
      const dictBytes = dictBuffers[ci];
      if (dictBytes.equals(targetBytes)) continue;
      pairs.push({ asset, d, bytes: targetBytes, dictionary: dictBytes });
    }
  }

  const [frames, brotli] = await Promise.all([zstdBatch(pairs), dcbBatch(pairs)]);
  const results = await Promise.all(
    pairs.map(async ({ asset, d, dictionary: dictBytes }, i) => {
      const { out: dczBytes, tag, digest } = frameDcz(frames[i], dictBytes);
      const plainTwin = twinSizes.get(asset.name) ?? pairs[i].bytes.length;
      const deltaName = naming.shellDeltaName(asset, tag);
      await writeDcb(io, `${out}/public/ad/${deltaName}`, brotli[i], digest, Math.min(plainTwin, dczBytes.length));
      if (dczBytes.length >= plainTwin) {
        return { skipped: `delta: SKIPPED ${asset.name} vs ${d.hash8} (dcz ${dczBytes.length} >= br ${plainTwin})`, length: 0 };
      }

      await io.write(`${out}/public/ad/${deltaName}`, dczBytes);
      return {
        skipped: null,
        log: `delta: /ad/${deltaName} ${dczBytes.length} bytes (vs ${plainTwin} plain br)`,
        length: dczBytes.length,
      };
    }),
  );

  let n = 0;
  let deltaBytes = 0;
  for (const r of results) {
    if (r.skipped) {
      console.log(r.skipped);
    } else {
      n++;
      deltaBytes += r.length;
      console.log(r.log);
    }
  }

  const changed = shell.some((a) => cands.some((d) => d.base === a.base && d.ext === a.ext && d.hash8 !== a.hash8));
  if (n) console.log(`delta: ${n} dcz delta(s), ${deltaBytes} bytes total`);
  else if (changed) console.log("delta: WARNING the shell changed but every candidate lost to plain brotli — dictionary compression may not be working");
  else console.log("delta: none needed (every dictionary candidate matches the shipping shell)");
}

type PageDeltaJob =
  | { kind: "page"; slug: string; tag: string; bytes: Buffer; dictBytes: Buffer; br: Buffer }
  | { kind: "family"; page: string; slug: string; bytes: Buffer; dictBytes: Buffer; br: Buffer; frame: Buffer };

/** Step 8: precompresses every HTML page at brotli q11, selects the family dictionary, and writes /pd/ deltas. */
export async function compressPagesAndDeltas(
  out: string,
  dictDir: string,
  brotliQ11: BrotliQ11,
  zstdBatch: DictionaryBatch,
  dcbBatch: DictionaryBatch,
  io: BuildIO,
  ops: {
    parsePageSnapshot: (name: string) => PageSnapshot | null;
    pageSlug: (page: string) => string;
    pageDeltaName: (slug: string, tag: string) => string;
    readCommittedFamily: () => Promise<{ name: string; hash8: string; bytes: Buffer } | null>;
    readPreviousFamily: () => Promise<{ name: string; hash8: string; bytes: Buffer } | null>;
    familyDeltaName: (hash8: string, tag: string) => string;
    chooseFamilyDictionary: (input: { fresh: Buffer; committed: Buffer | null; pages: Buffer[]; encode: DictionaryBatch }) => Promise<FamilyChoice>;
    familyNameFor: (dictionary: Buffer) => string;
    familyReportPath: string;
  },
): Promise<void> {
  const pages = (await readdir(`${out}/public`, { recursive: true })).filter((rel) => rel.endsWith(".html") && !rel.endsWith(".src.html"));
  const dicts = await readdir(dictDir).catch(() => [] as string[]);
  const pageDicts = dicts.map(ops.parsePageSnapshot).filter((d): d is PageSnapshot => d !== null);

  const compressedPages = await Promise.all(
    pages.map(async (page) => {
      const bytes = await readFile(`${out}/public/${page}`);
      return { page, bytes, br: await brotliQ11(bytes) };
    }),
  );

  const freshFamily = trainFamilyDictionary(
    compressedPages.toSorted((x, y) => (x.page < y.page ? -1 : x.page > y.page ? 1 : 0)).map(({ bytes }) => bytes),
    FAMILY_DICT_SIZE,
  );
  if (freshFamily.readUInt32LE(0) === 0xec30a437) {
    throw new Error("page-family dictionary starts with the zstd --train magic; dcz needs RAW bytes");
  }
  console.log(`site-page corpus: fresh candidate ${hash8(freshFamily)} (${freshFamily.length} raw bytes, trained on ${compressedPages.length} pages)`);
  const committedFamily = await ops.readCommittedFamily();
  const family = await ops.chooseFamilyDictionary({
    fresh: freshFamily,
    committed: committedFamily?.bytes ?? null,
    pages: compressedPages.map(({ bytes }) => bytes),
    encode: zstdBatch,
  });
  const dictionary = family.dictionary;
  const committedHash = committedFamily?.hash8 ?? null;
  const familyName = ops.familyNameFor(dictionary);
  await io.write(`${out}/public/a/${familyName}`, dictionary);
  const familyBr = await brotliQ11(dictionary);
  if (familyBr.length < dictionary.length) await io.write(`${out}/public/a/${familyName}.br`, familyBr);

  // The shipped dictionary as a delta against each older family dictionary browsers
  // may hold: the committed one (while a fresh corpus ships) and the one the last roll
  // replaced. The Link fetch that brings a new family dictionary carries the old hash
  // because the offer names "" (DICTIONARY_TYPES in src/worker/lib/assets.ts).
  {
    const previousFamily = await ops.readPreviousFamily();
    const held = [committedFamily, previousFamily].filter(
      (d, i, all): d is NonNullable<typeof d> => d !== null && !d.bytes.equals(dictionary) && all.findIndex((o) => o?.hash8 === d.hash8) === i,
    );
    const updates = held.map((d) => ({ bytes: dictionary, dictionary: d.bytes }));
    const [frames, brotli] = await Promise.all([zstdBatch(updates), dcbBatch(updates)]);
    if (held.length) await mkdir(`${out}/public/ad`, { recursive: true });
    for (const [i, d] of held.entries()) {
      const { out: dczBytes, tag, digest } = frameDcz(frames[i], d.bytes);
      const deltaName = ops.familyDeltaName(hash8(dictionary), tag);
      await writeDcb(io, `${out}/public/ad/${deltaName}`, brotli[i], digest, Math.min(familyBr.length, dczBytes.length));
      if (dczBytes.length >= familyBr.length) {
        console.log(`family-delta: SKIPPED ${familyName} vs ${d.hash8} (dcz ${dczBytes.length} >= br ${familyBr.length})`);
        continue;
      }

      await io.write(`${out}/public/ad/${deltaName}`, dczBytes);
      console.log(`family-delta: /ad/${deltaName} ${dczBytes.length} bytes vs ${d.hash8} (plain br ${familyBr.length})`);
    }
  }

  await io.write(FAMILY_FRESH, freshFamily);
  await io.write(
    ops.familyReportPath || FAMILY_REPORT,
    JSON.stringify(
      {
        shipped: hash8(dictionary),
        source: family.source,
        fresh: hash8(freshFamily),
        committed: committedFamily?.hash8 ?? null,
        freshTotal: family.freshTotal,
        committedTotal: family.committedTotal,
        drift: family.drift,
        threshold: family.threshold,
        pages: compressedPages.length,
      } satisfies FamilyReport,
      null,
      2,
    ) + "\n",
  );

  const pct = (n: number | null) => {
    const v = n ?? 0;
    return `${v >= 0 ? "+" : ""}${(v * 100).toFixed(1)}%`;
  };
  if (family.source === "committed") {
    console.log(
      `page-family: shipping the COMMITTED dictionary ${committedHash} (family tier ${family.committedTotal} B; fresh ${hash8(freshFamily)} would be ${family.freshTotal} B, drift ${pct(family.drift)} within the ${pct(family.threshold).slice(1)} line)`,
    );
  } else if (committedHash) {
    console.log(
      `page-family: shipping the FRESH dictionary ${hash8(dictionary)}: the committed ${committedHash} has drifted ${pct(family.drift)} past the ${pct(family.threshold).slice(1)} line (${family.committedTotal} B against ${family.freshTotal} B). Run \`bun run dict:roll\` once this deploys, so the next build keeps this URL.`,
    );
  } else {
    console.log(
      `page-family: shipping the FRESH dictionary ${hash8(dictionary)}; ${FAMILY_DICT_DIR} is empty. Run \`bun run dict:roll\` once this deploys, so the next build keeps this URL.`,
    );
  }
  console.log(`shell-assets: page dictionary -> /a/${familyName}`);

  const familyBytes = dictionary;
  const familyTag = dictionaryTag(familyBytes);
  console.log(`page-delta: site-page dictionary ${familyName} (${familyBytes.length} bytes, tag ${familyTag})`);
  await mkdir(`${out}/public/pd`, { recursive: true });

  const brotliPages = compressedPages.filter(({ bytes, br }) => br.length < bytes.length);
  await Promise.all(brotliPages.map(({ page, br }) => io.write(`${out}/public/${page}.br`, br)));
  const brCount = brotliPages.length;
  const brRaw = brotliPages.reduce((total, { bytes }) => total + bytes.length, 0);
  const brEnc = brotliPages.reduce((total, { br }) => total + br.length, 0);

  const deltaJobs: PageDeltaJob[] = (
    await Promise.all(
      compressedPages.map(async ({ page, bytes, br }, index) => {
        const jobs: PageDeltaJob[] = [];
        const slug = ops.pageSlug(page);
        for (const candidate of pageDicts.filter((d) => d.slug === slug)) {
          const dictBytes = brotliDecompressSync(await readFile(`${dictDir}/${candidate.name}`));
          if (dictBytes.equals(bytes)) continue;
          jobs.push({ kind: "page", slug, tag: candidate.tag, bytes, dictBytes, br });
        }
        jobs.push({ kind: "family", page, slug, bytes, dictBytes: familyBytes, br, frame: family.frames[index] });
        return jobs;
      }),
    )
  ).flat();

  const toEncode = deltaJobs.filter((job): job is Extract<PageDeltaJob, { kind: "page" }> => job.kind === "page");
  const frames = await zstdBatch(toEncode.map(({ bytes, dictBytes }) => ({ bytes, dictionary: dictBytes })));
  const encoded = toEncode.map(({ dictBytes }, i) => frameDcz(frames[i], dictBytes));
  let encodedIndex = 0;
  const deltas = deltaJobs.map((job) => (job.kind === "family" ? frameDcz(job.frame, job.dictBytes) : encoded[encodedIndex++]));

  const brotli = await dcbBatch(deltaJobs.map(({ bytes, dictBytes }) => ({ bytes, dictionary: dictBytes })));
  const paired: string[] = [];
  const deltaWrites = await Promise.all(
    deltaJobs.map(async (job, i) => {
      const { out: dczBytes, tag, digest } = deltas[i];
      const path = `${out}/public/pd/${ops.pageDeltaName(job.slug, tag)}`;
      const hasDcb = await writeDcb(io, path, brotli[i], digest, Math.min(job.br.length, dczBytes.length));
      if (dczBytes.length >= job.br.length) {
        const label = job.kind === "page" ? `per-page ${job.tag.slice(0, 8)}` : "site-page";
        return { job, out: dczBytes, skipped: `page-delta: SKIPPED ${job.slug} vs ${label} (dcz ${dczBytes.length} >= br ${job.br.length})` };
      }
      await io.write(path, dczBytes);
      if (hasDcb && job.kind === "family") paired.push("/" + job.page.replace(/(^|\/)index\.html$/, "").replace(/\.html$/, ""));
      return { job, out: dczBytes, skipped: null };
    }),
  );

  {
    const p = `${out}/src/worker/lib/shell-assets.ts`;
    const src = await readFile(p, "utf8");
    const dictionaryLine = `export const PAGE_DICTIONARY: string = ${JSON.stringify(`/a/${familyName}`)}; // build:page-dictionary`;
    const patched = src.replace(/^export const PAGE_DICTIONARY(: string)? = .*\/\/ build:page-dictionary$/m, dictionaryLine);
    if (patched === src) throw new Error("shell-assets.js: the `// build:page-dictionary` marker line was not found");
    const manifest = { tag: familyTag, paths: paired.sort() };
    const ready = patched.replace(
      /^export const CODEC_PAIRS: .*\/\/ build:codec-pairs$/m,
      "export const CODEC_PAIRS = " + JSON.stringify(manifest) + "; // build:codec-pairs",
    );
    if (ready === patched) throw new Error("Missing codec pairs marker");
    await io.write(p, ready);
  }

  let dCount = 0;
  let dBytes = 0;
  let dPlain = 0;
  let pageCount = 0;
  let pageBytes = 0;
  let familyCount = 0;
  let familyBytesOut = 0;

  for (const { job, out: dczBytes, skipped } of deltaWrites) {
    if (skipped) {
      console.log(skipped);
      continue;
    }
    dCount++;
    dBytes += dczBytes.length;
    dPlain += job.br.length;
    if (job.kind === "page") {
      pageCount++;
      pageBytes += dczBytes.length;
    } else {
      familyCount++;
      familyBytesOut += dczBytes.length;
    }
  }
  console.log(`pages: ${brCount} brotli q11 twins, ${(brRaw / 1024).toFixed(1)}KB -> ${(brEnc / 1024).toFixed(1)}KB`);
  console.log(
    dCount
      ? `page-delta: ${dCount} dcz delta(s), ${dBytes} bytes against ${dPlain} plain brotli (${pageCount} per-page/${pageBytes} B, ${familyCount} family/${familyBytesOut} B)`
      : `page-delta: none (no dictionary candidate beat plain brotli)`,
  );
}

/** Compacts staged pretty-printed JSON and XML files outside /a/, /md/, and .src.* twins. */
export async function compactStagedData(out: string, io: BuildIO): Promise<void> {
  const all = await readdir(`${out}/public`, { recursive: true });
  const targets = all.filter(
    (rel) => !/\.src\./.test(rel) && !rel.startsWith("md/") && !rel.startsWith("a/") && (rel.endsWith(".json") || rel.endsWith(".xml")),
  );
  const results = await Promise.all(
    targets.map(async (rel) => {
      const path = `${out}/public/${rel}`;
      const src = await readFile(path, "utf8");
      let compact: string;
      let reordered = false;
      if (rel.endsWith(".json")) {
        try {
          compact = minifyJson(src);
        } catch {
          return 0;
        }
        // Photo fields are read by key. Keep the order of photos and arrays.
        const collection = rel === "images/metadata.json";
        if (collection || /^images\/meta\/[^/]+\.json$/.test(rel)) {
          const plans: Record<string, Move> = photoFields;
          const move = plans[createHash("sha256").update(compact).digest("hex")];
          if (move && move.collection === collection) {
            compact = moveField(compact, move);
            reordered = true;
          }
        }
      } else {
        compact = minifyXml(src);
      }
      if (compact.length < src.length || (reordered && compact.length === src.length && compact !== src)) {
        await io.write(path, compact);
        return src.length - compact.length;
      }
      return 0;
    }),
  );
  const files = results.filter((n) => n > 0).length;
  const saved = results.reduce((sum, n) => sum + n, 0);
  if (files < 8)
    throw new Error(
      `compact-data: only ${files} JSON/XML files were compacted (expected 8+); did the walk stop reaching the staged tree, or did the sources stop being pretty-printed?`,
    );
  console.log(`compact-data: ${files} JSON/XML files re-serialised without indentation, ${(saved / 1024).toFixed(1)}KB raw saved`);
}

/** Precompresses static text assets claimed by the Worker into brotli q11 .br twins. */
export async function precompressTextTwins(out: string, brotliQ11: BrotliQ11, twinned: readonly RegExp[], io: BuildIO): Promise<void> {
  const RENDERED = new Set(["rn.md"]);
  const all = await readdir(`${out}/public`, { recursive: true });
  const have = new Set(all);
  const candidates = all.filter((rel) => twinned.some((re) => re.test(rel)) && !RENDERED.has(rel) && !have.has(`${rel}.br`) && !rel.startsWith("md/"));
  const compressed = await Promise.all(
    candidates.map(async (rel) => {
      const bytes = await readFile(`${out}/public/${rel}`);
      return { rel, bytes, br: await brotliQ11(bytes) };
    }),
  );
  const wins = compressed.filter(({ bytes, br }) => br.length < bytes.length);
  await Promise.all(wins.map(({ rel, br }) => io.write(`${out}/public/${rel}.br`, br)));
  for (const { rel, bytes, br } of compressed) {
    if (br.length >= bytes.length) console.log(`text-twins: SKIPPED /${rel} (br ${br.length} >= raw ${bytes.length})`);
  }
  const raw = wins.reduce((t, { bytes }) => t + bytes.length, 0);
  const enc = wins.reduce((t, { br }) => t + br.length, 0);
  if (wins.length < 200) {
    throw new Error(
      `text-twins: only ${wins.length} static text twins written; the walk expected 200+ (241 on 2026-08-31, from 271 static text files less the 30 the globs above deliberately leave to the asset layer), so the globs have stopped matching the staged tree`,
    );
  }
  console.log(`text-twins: ${wins.length} brotli q11 twins for static text assets, ${(raw / 1024).toFixed(1)}KB -> ${(enc / 1024).toFixed(1)}KB`);
}
