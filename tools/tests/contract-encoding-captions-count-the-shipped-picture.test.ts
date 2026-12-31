// ── /garage/encoding compares bytes, so its samples hold picture and no more ──
//
// The two grayscale AVIFs carried 5,306 bytes of camera EXIF and XMP each until
// 2026-12-26, half of every file. The page showed AVIF 14% larger than the JPEG
// on a frame where AVIF is 44% smaller. This holds each caption to its file and
// each file to its pixels.
import { readdirSync, readFileSync } from "node:fs";
import { assert, test } from "./contract-shared.ts";

const read = (path: string) => readFileSync(new URL(`../../${path}`, import.meta.url));
const CARD =
  /<figure class="enc-card"><img src="(\/garage\/enc\/[^"?]+)[^>]* width="(\d+)" height="(\d+)"[^>]*>.*?<data value="([\d,]+) bytes">([\d.]+) KB<\/data>.*?([\d.]+) b\/px/g;
const METADATA = /eXIf|Exif|adobe\.xmp|adobe:ns:meta/;

test("every encoder card prints its own file's size, and no sample carries camera metadata", () => {
  const cards = [...read("src/pages/garage/encoding.html").toString().matchAll(CARD)];
  assert.equal(cards.length, 15);
  for (const [, src, width, height, bytes, kb, bpp] of cards) {
    const file = read(`public${src}`);
    assert.equal(bytes, file.length.toLocaleString("en-US"), `${src}: bytes`);
    assert.equal(kb, (file.length / 1024).toFixed(1), `${src}: KB`);
    assert.equal(bpp, (file.length / (Number(width) * Number(height))).toFixed(2), `${src}: b/px`);
  }
  for (const name of readdirSync(new URL("../../public/garage/enc/", import.meta.url))) {
    assert.ok(!METADATA.test(read(`public/garage/enc/${name}`).toString("latin1")), `${name} carries camera metadata; write it again without`);
  }
});
