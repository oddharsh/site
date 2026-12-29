// After bun run build, run with Node 26+ from the repository root.
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync, writeFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { brotliDecompressSync } from "node:zlib";
import { deltaVariant, dczHeader, pageSlug } from "../../src/worker/lib/dictionary-names.ts";
import assert from "node:assert/strict";

const root = ".build/public";
const dicts = new Map(),
  targets = new Map();
for (const file of readdirSync("src/dict", { recursive: true, withFileTypes: true })) {
  if (!file.isFile()) continue;
  const data = readFileSync(file.parentPath + "/" + file.name);
  const raw = file.name.endsWith(".br") ? brotliDecompressSync(data) : data;
  dicts.set(createHash("sha256").update(raw).digest("hex"), raw);
}
for (const file of readdirSync(root, { recursive: true, encoding: "utf8" })) {
  if (file.endsWith(".html")) targets.set("pd/" + pageSlug(file), file);
  if (/^a\/[^/]+\.(css|js|svg|dict)$/.test(file)) targets.set("ad/" + file.slice(2, file.lastIndexOf(".")), file);
}
const familyOnly = process.argv.includes("--family");
const family = readdirSync(root + "/a").filter((name) => name.endsWith(".dict"));
assert.equal(family.length, 1);
const current = createHash("sha256")
  .update(readFileSync(root + "/a/" + family[0]))
  .digest("hex");
const dir = mkdtempSync(tmpdir() + "/encodings-");
try {
  const flags = execFileSync("pkg-config", ["--cflags", "--libs", "libbrotlidec", "libzstd"], { encoding: "utf8" }).trim().split(/\s+/);
  execFileSync("clang", ["-O2", "-o", dir + "/bench", "tools/bench/dict-decode.c", ...flags]);
  for (const kind of familyOnly ? ["pd"] : ["pd", "ad"]) {
    const ids: string[] = [];
    const pairs: { path: string; saved: number }[] = [];
    let dcb = 0,
      dcz = 0,
      brTime = 0,
      zTime = 0;
    const files = readdirSync(root + "/" + kind)
      .filter((name) => !familyOnly || name.includes("." + current + "."))
      .sort();
    const staged = new Set(files.filter((name) => name.endsWith(".dcb")));
    assert(staged.size, "build did not stage DCB variants");
    for (const name of files.filter((name) => name.endsWith(".dcz"))) {
      const match = name.match(/^(.+)\.([a-f0-9]{64})\.dcz$/);
      assert(match, name);
      const [, base, tag] = match;
      const dictionary = dicts.get(tag);
      assert(dictionary, name);
      const path = targets.get(kind + "/" + base);
      assert(path, name);
      const raw = readFileSync(root + "/" + path);
      const frame = readFileSync(root + "/" + kind + "/" + name);
      const header = Buffer.from(dczHeader(Buffer.from(tag, "hex")));
      assert(frame.subarray(0, header.length).equals(header));
      const twin = deltaVariant(name, "dcb");
      // Only time actual pairs. Node's synchronous encoder can produce
      // different bytes from the Bun build for the same input.
      if (!staged.delete(twin)) continue;
      const actual = readFileSync(root + "/" + kind + "/" + twin);
      assert(actual.subarray(0, 36).equals(Buffer.from("ff444342" + tag, "hex")), twin);
      assert(actual.length < frame.length, twin);
      const compressed = actual.subarray(36);
      const id = String(ids.length);
      ids.push(id);
      pairs.push({ path, saved: frame.length - actual.length });
      for (const [ext, body] of Object.entries({ raw, dict: dictionary, dcb: compressed, dcz: frame.subarray(header.length) }))
        writeFileSync(dir + "/" + id + "." + ext, body);
      dcz += frame.length;
      dcb += compressed.length + 36;
    }
    // DCB can beat the ordinary twin even when DCZ did not.
    for (const name of staged) {
      const match = name.match(/^(.+)\.([a-f0-9]{64})\.dcb$/);
      assert(match);
      const [, base, tag] = match;
      const path = root + "/" + targets.get(kind + "/" + base);
      const actual = readFileSync(root + "/" + kind + "/" + name);
      assert(actual.length < readFileSync(path + ".br").length);
      assert(actual.subarray(0, 36).equals(Buffer.from("ff444342" + tag, "hex")));
      const options = { dictionary: dicts.get(tag), maxOutputLength: readFileSync(path).length };
      assert(brotliDecompressSync(actual.subarray(36), options).equals(readFileSync(path)));
    }
    assert(ids.length);
    const rows = execFileSync(dir + "/bench", [dir, ...ids], { encoding: "utf8" })
      .trim()
      .split("\n");
    assert.equal(rows.length, ids.length);
    for (const row of rows) {
      const [id, , b, zstd] = row.split("\t").map(Number);
      if (process.argv.includes("--detail")) {
        const { path, saved } = pairs[id];
        console.log(JSON.stringify({ path, saved, dcbUs: b, dczUs: zstd, serialMbps: b > zstd ? (8 * saved) / (b - zstd) : null }));
      }
      brTime += b;
      zTime += zstd;
    }
    console.log({ kind, pairs: ids.length, dcb, dcz, dcbOnly: staged.size, dcbUs: brTime / ids.length, dczUs: zTime / ids.length });
  }
} finally {
  rmSync(dir, { recursive: true });
}
