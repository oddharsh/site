// ── /lwe/encoding prints the sizes of the files it compares ──────────────────
//
// The page used to download every file to print its size, and the 6 behind the
// table came to 271,685 bytes that nothing drew (measured 2026-12-26). The
// numbers are written into the page now, so regenerating public/garage/enc can
// leave them stale. When this fails, copy the size it names into
// pipelines/lwe/specs/encoding.json, run `bun pipelines/lwe/generate.ts page
// encoding --force`, and reread the prose that ranks the encoders.
import { statSync } from "node:fs";
import { assert, readFileSync, test } from "./contract-shared.ts";

const ROOT = new URL("../../", import.meta.url);
const read = (path: string) => readFileSync(new URL(path, ROOT), "utf8");
const size = (file: string) => statSync(new URL(`public/garage/enc/${file}`, ROOT)).size;
const wrap = (bytes: number) => `<data value="${bytes.toLocaleString("en-US")} bytes">${(bytes / 1024).toFixed(1)} KB</data>`;

const PIXELS = 400 * 266;
const TABLE = [
  ["PNG", "lossless", "c-png.png"],
  ["JPEG", "baseline q82", "c-sips82.jpg"],
  ["jpegli", "q82", "c-jl82.jpg"],
  ["zenjpeg", "q84 · shipped", "c-zc84.jpg"],
  ["WebP", "q80", "c-wp80.webp"],
  ["AVIF", "q63", "c-av63.avif"],
];
const CELLS = [
  ...["z-zc90.jpg", "z-zc50.jpg", "z-zc22.jpg", "z-wp90.webp", "z-wp50.webp", "z-wp22.webp", "z-av78.avif", "z-av42.avif", "z-av18.avif"],
  ...["z-enc-baseline.jpg", "z-enc-mozjpeg.jpg", "z-enc-jpegli.jpg", "z-enc-zenc.jpg"],
  ...["z-ch444.jpg", "z-ch422.jpg", "z-ch420.jpg"],
];

const PAGE = read("src/pages/lwe/encoding.html");
const SPEC: { messages: { demo?: { html: string } }[] } = JSON.parse(read("pipelines/lwe/specs/encoding.json"));

for (const [where, html] of [
  ["src/pages/lwe/encoding.html", PAGE],
  ["pipelines/lwe/specs/encoding.json", SPEC.messages.map((m) => m.demo?.html ?? "").join("\n")],
]) {
  test(`${where}: the table states each file's size, bytes per pixel and share of the PNG`, () => {
    const png = size("c-png.png");
    const smallest = Math.min(...TABLE.slice(1).map(([, , file]) => size(file)));
    const rows = TABLE.map(([name, setting, file]) => {
      const bytes = size(file);
      return (
        `<tr${bytes === smallest ? ' class="win"' : ""}><td><b>${name}</b> <span class="dim">${setting}</span></td>` +
        `<td class="mono">${wrap(bytes)}</td><td class="mono">${(bytes / PIXELS).toFixed(2)}</td>` +
        `<td class="mono">${Math.round((bytes / png) * 100)}%</td></tr>`
      );
    });
    const table = /<table class="bpp-tbl">[\s\S]*?<tbody[^>]*>([\s\S]*?)<\/tbody>/.exec(html);
    assert.deepEqual(table?.[1].match(/<tr[\s\S]*?<\/tr>/g), rows);
  });

  test(`${where}: each zoomed crop states the size of the file it shows`, () => {
    const cells = [...html.matchAll(/<figure class="zcell"><img src="\/garage\/enc\/([^"?]+)[^>]*><figcaption>[^<]*<br>([\s\S]*?)<\/figcaption>/g)];
    assert.deepEqual(
      cells.map(([, file, stated]) => `${file}: ${stated}`),
      CELLS.map((file) => `${file}: ${wrap(size(file))}`),
    );
  });
}

test("src/pages/lwe/encoding.html: only the progressive demo fetches files, and it decodes them", () => {
  assert.deepEqual(PAGE.match(/\bfetch\([^)]*\)/g), ['fetch(p.getAttribute("data-pj-src")']);
});
