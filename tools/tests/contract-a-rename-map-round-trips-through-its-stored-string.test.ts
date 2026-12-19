// ── a rename map round-trips through its stored string ──────────────────────
//
// config/minify-picks.json stores each pick's renames as one string, names in
// ordinal order with "-" for a skipped ordinal (tools/lib/minify-picks.ts).
// The literal cases pin the format; the seeded property checks that decoding
// gives back the exact map for any increasing ordinals and any name length,
// since every name the renamer picks today is 1 character and a bigger scope
// would give it 2.
import type { RenameMap } from "spokeshave/rename";
import { assert, test } from "./contract-shared.ts";
import { decodeRenames, encodeRenames } from "../lib/minify-picks.ts";

test("a map stores as its names by ordinal, with - for a skipped one", () => {
  assert.equal(
    encodeRenames([
      [0, "t"],
      [1, "e"],
      [3, "ab"],
    ]),
    "t e - ab",
  );
  assert.deepEqual(decodeRenames("t e - ab"), [
    [0, "t"],
    [1, "e"],
    [3, "ab"],
  ]);
  assert.equal(encodeRenames([[2, "n"]]), "- - n");
  assert.deepEqual(decodeRenames("- - n"), [[2, "n"]]);
});

test("an empty map stores as an empty string, and a one-name map does not", () => {
  assert.equal(encodeRenames([]), "");
  assert.deepEqual(decodeRenames(""), []);
  assert.equal(encodeRenames([[0, "t"]]), "t");
  assert.deepEqual(decodeRenames("t"), [[0, "t"]]);
});

test("a map the string can't hold throws instead of storing a different one", () => {
  assert.throws(
    () =>
      encodeRenames([
        [1, "t"],
        [1, "e"],
      ]),
    /ordinals must increase, got 1 after 1/,
  );
  assert.throws(
    () =>
      encodeRenames([
        [2, "t"],
        [0, "e"],
      ]),
    /ordinals must increase, got 0 after 2/,
  );
  assert.throws(() => encodeRenames([[0, "-"]]), /rename 0 is not an identifier: "-"/);
  assert.throws(() => encodeRenames([[0, "a b"]]), /rename 0 is not an identifier: "a b"/);
  assert.throws(() => encodeRenames([[0, ""]]), /rename 0 is not an identifier: ""/);
});

test("a seeded map of any increasing ordinals and name lengths decodes to itself", () => {
  let seed = 1;
  const next = (n: number) => ((seed = (Math.imul(seed, 1103515245) + 12345) >>> 0), seed % n);
  const letters = "abcdefghijklmnopqrstuvwxyz$_";
  for (let run = 0; run < 500; run++) {
    const map: RenameMap = [];
    let ordinal = -1;
    for (let count = next(40); count > 0; count--) {
      ordinal += 1 + next(4);
      const length = 1 + next(3);
      map.push([ordinal, Array.from({ length }, () => letters[next(letters.length)]).join("")]);
    }
    assert.deepEqual(decodeRenames(encodeRenames(map)), map, `run ${run} (seed ${seed})`);
  }
});
