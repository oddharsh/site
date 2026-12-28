// ── a published photo tier's name names its bytes ─────────────────────────────
// /i/<stem>[-tier].<hash8>.<ext> is served immutable for a year, so the name is
// a promise that those exact bytes sit behind it. The pipeline mints the name
// (tools/photos/pipeline-json.ts hashTiers) and the build already reads and
// hashes every tier for fingerprints.json. These pin that the build refuses a
// tier whose bytes changed under a name it kept, which is what a re-encode
// written into public/i in place produces.
import { assert, test } from "./contract-shared.ts";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildImageFingerprints } from "../lib/photo-indexes.ts";

const hash8 = (bytes: string) => createHash("sha256").update(bytes).digest("hex").slice(0, 8);

// One photo, its four tiers holding distinct bytes, named honestly unless `stale`
// names the tier whose bytes are rewritten after its name was minted.
async function tree(stale?: "a" | "j" | "s" | "x") {
  const root = await mkdtemp(join(tmpdir(), "photo-tiers-"));
  await mkdir(join(root, "public/images"), { recursive: true });
  await mkdir(join(root, "public/i"), { recursive: true });
  const bytes = { a: "full avif", j: "full jpeg", s: "400 avif", x: "200 avif" };
  const entry = { a: hash8(bytes.a), j: hash8(bytes.j), s: hash8(bytes.s), x: hash8(bytes.x) };
  const names = { a: `P1.${entry.a}.avif`, j: `P1.${entry.j}.jpg`, s: `P1-400.${entry.s}.avif`, x: `P1-200.${entry.x}.avif` };
  for (const tier of ["a", "j", "s", "x"] as const) {
    await writeFile(join(root, "public/i", names[tier]), tier === stale ? `${bytes[tier]}, re-encoded` : bytes[tier]);
  }
  await writeFile(join(root, "public/images/hashes.json"), JSON.stringify({ P1: entry }));
  return { root, names };
}

test("fingerprints index every tier whose bytes match its name", async () => {
  const { root } = await tree();
  try {
    const built = await buildImageFingerprints(root);
    assert.deepEqual({ photos: built.photos, tiers: built.tiers }, { photos: 1, tiers: 4 });
    assert.equal(built.index[createHash("sha256").update("400 avif").digest("hex")], "P1:s");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("fingerprints refuse a tier re-encoded under the name it already had", async () => {
  const { root, names } = await tree("s");
  try {
    await assert.rejects(buildImageFingerprints(root), new RegExp(`image fingerprints: ${names.s.replaceAll(".", "\\.")} holds bytes hashing to [0-9a-f]{8}`));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
