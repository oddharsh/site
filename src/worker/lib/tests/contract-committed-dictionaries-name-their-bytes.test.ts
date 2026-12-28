// ── every committed dictionary holds the bytes its name names ─────────────────
// A shell dictionary in src/dict/a-dict is named <base>.<hash8>.<ext> after the
// /a/ asset a browser held, and a page snapshot in src/dict/p-dict after the tag
// a browser holding it would send. The build pairs a dictionary with its asset
// by that name and never rehashes it (tools/build.ts, step 7), so a file whose
// bytes and name disagree becomes a delta no client can decode, or dead weight
// that the roll's prune keeps forever because its name is still live.
//
// The roll wrote two such files on 2026-10-01 (#1072): its fallback fetch kept
// a 404's 9-byte body, "not found", under the names of two quiz assets the walk
// had found referenced but not served.
import { assert, test } from "../../../../tools/tests/contract-shared.ts";
import { readdirSync, readFileSync } from "node:fs";
import { brotliDecompressSync } from "node:zlib";
import { hash8 } from "../../../../tools/lib/page-family.ts";
import { dictionaryTag } from "../../../../tools/lib/dcz.ts";
import { parsePageSnapshot, parseShellAsset } from "../dictionary-names.ts";

const listed = (dir: string) => readdirSync(dir).filter((name) => !name.startsWith("."));

test("every src/dict/a-dict file hashes to the name it carries", () => {
  const names = listed("src/dict/a-dict");
  const wrong = names.flatMap((name) => {
    const asset = parseShellAsset(name);
    if (!asset) return [`${name}: not a <base>.<hash8>.<ext> name`];
    const actual = hash8(readFileSync(`src/dict/a-dict/${name}`));
    return actual === asset.hash8 ? [] : [`${name}: bytes hash to ${actual}`];
  });
  assert.ok(names.length > 100, `only ${names.length} shell dictionaries; the walk read the wrong directory`);
  assert.deepEqual(wrong, []);
});

test("every src/dict/p-dict snapshot decodes to the tag it carries", () => {
  const names = listed("src/dict/p-dict");
  const wrong = names.flatMap((name) => {
    const snapshot = parsePageSnapshot(name);
    if (!snapshot) return [`${name}: not a <slug>.<tag16>.html.br name`];
    const actual = dictionaryTag(brotliDecompressSync(readFileSync(`src/dict/p-dict/${name}`))).slice(0, 16);
    return actual === snapshot.tag ? [] : [`${name}: bytes tag as ${actual}`];
  });
  assert.ok(names.length > 100, `only ${names.length} page snapshots; the walk read the wrong directory`);
  assert.deepEqual(wrong, []);
});
