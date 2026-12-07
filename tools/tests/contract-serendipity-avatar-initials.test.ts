// ── Serendipity avatar initials (serendipity/serendipity.ts avatar) ──────────
// Guest names arrive from Luma as whatever the guest typed, emoji included.
// A string index reads one UTF-16 code unit, so a name that opens on an emoji
// (two units, a surrogate pair) gave an initial of half a character, which
// draws as a replacement glyph. The initials take whole code points.
import { assert, test } from "./contract-shared.ts";
import { avatar } from "../../serendipity/serendipity.ts";

const initials = (name: string) => /aria-hidden="true">(.*)<\/span>$/.exec(avatar(name))?.[1];

test("initials take the first letter of the first two words", () => {
  assert.equal(initials("Ada Lovelace"), "AL");
  assert.equal(initials("ada"), "A");
});

test("a name that opens on an emoji keeps the whole emoji, not half of it", () => {
  assert.equal(initials("👩🏽‍💻 Priya"), "👩P");
  assert.equal(initials("𝓐lice 𝓑ob"), "𝓐𝓑");
});

test("an empty or blank name reads as a question mark", () => {
  assert.equal(initials(""), "?");
  assert.equal(initials("   "), "?");
});
