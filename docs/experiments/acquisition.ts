// bun run build && bun docs/experiments/acquisition.ts [--traffic]
import { readFileSync, readdirSync, statSync, existsSync } from "node:fs";
import { createHash } from "node:crypto";
import { brotliCompressSync, constants as z, zstdCompressSync, zstdDecompressSync } from "node:zlib";
import assert from "node:assert/strict";
import { trainFamilyDictionary } from "../../tools/lib/family-trainer.ts";
import { DCZ_HEADER_BYTES, DCZ_ZSTD_LEVEL, pageSlug, pageDeltaName } from "../../src/worker/lib/dictionary-names.ts";

const root = ".build/public/";
const pages = readdirSync(root, { recursive: true, encoding: "utf8" })
  .filter((f) => f.endsWith(".html.br") && !f.endsWith(".src.html.br"))
  .sort()
  .map((f) => {
    const file = f.slice(0, -3);
    const path = "/" + file.replace(/(^|\/)index\.html$/, "").replace(/\.html$/, "");
    return { file, path, raw: readFileSync(root + file), br: statSync(root + f).size, weight: 0 };
  });
assert(pages.length);
let eligibleWeight = 0;
if (process.argv.includes("--traffic")) {
  const { analyticsRows } = await import("../../tools/lib/cf.ts");
  const { classifyRequest, parseLogRow, rowsQuery } = await import("../../tools/lib/user-bytes.ts");
  const rows = await analyticsRows(rowsQuery(7));
  assert(rows.length < 100000);
  let eligible = 0,
    matched = 0;
  for (const row of rows) {
    const r = parseLogRow(row),
      v = classifyRequest(r, "strict");
    if (v.kind !== "person" || !v.chromium || v.tag || r.site !== "same-origin") continue;
    eligible++;
    eligibleWeight += r.si;
    const page = pages.find((p) => p.path === r.path);
    if (page) {
      matched++;
      page.weight += r.si;
    }
  }
  console.log({ eligible, matched });
}
const name = readdirSync(root + "a").find((f) => f.endsWith(".dict"));
const current = readFileSync(root + "a/" + name);
const tag = createHash("sha256").update(current).digest("hex");
for (const size of [0, 4, 8, 16, 32, 64]) {
  const dictionary = size
    ? trainFamilyDictionary(
        pages.map((p) => p.raw),
        size * 1024,
      )
    : current;
  const cost = size
    ? brotliCompressSync(dictionary, { params: { [z.BROTLI_PARAM_QUALITY]: 11, [z.BROTLI_PARAM_LGWIN]: 24, [z.BROTLI_PARAM_SIZE_HINT]: dictionary.length } })
        .length
    : statSync(root + "a/" + name + ".br").size;
  let sum = 0,
    weighted = 0,
    count = 0;
  for (const p of pages) {
    const staged = root + "pd/" + pageDeltaName(pageSlug(p.file), tag);
    let bytes = p.br;
    if (size) {
      const frame = zstdCompressSync(p.raw, { dictionary, params: { [z.ZSTD_c_compressionLevel]: DCZ_ZSTD_LEVEL } });
      assert(zstdDecompressSync(frame, { dictionary }).equals(p.raw));
      bytes = Math.min(bytes, frame.length + DCZ_HEADER_BYTES);
    } else if (existsSync(staged)) bytes = statSync(staged).size;
    sum += p.br - bytes;
    weighted += p.weight * (p.br - bytes);
    count += p.weight;
  }
  const mean = sum / pages.length;
  const gain = eligibleWeight ? weighted / eligibleWeight : mean;
  // Early trigger vs second-page offer: a successful early download saves
  // one extra delta. An abandoned trigger wastes the entire acquisition.
  console.log({
    size: size || "staged",
    pages: pages.length,
    cost,
    mean: Math.round(mean),
    weighted: count ? Math.round(gain) : null,
    breakEven: Math.ceil(cost / gain),
    minConversion: cost / (cost + gain),
  });
}
