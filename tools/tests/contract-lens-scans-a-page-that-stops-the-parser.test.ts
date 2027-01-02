// ── a page that stops workerd's HTML parser still gets a scan ────────────────
// workerd's HTMLRewriter throws where it can't tell how to read a tag, such as a
// <noscript> inside a <select>. Until 2026-12-27 that answered the whole scan with
// a 502. Bun's HTMLRewriter reads on, so only workerd can fail this.
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { bootWorker } from "../lib/workerd-boot.ts";
import { assert, test } from "./contract-shared.ts";

const HEAD = '<title>Shop</title><meta name="description" content="Flags"><img src="a.png">';
const PAGES = {
  whole: `${HEAD}<select><option>a</select><img src="b.png"><p>after</p>`,
  "a noscript in a select": `${HEAD}<select><noscript>n</noscript><option>a</select><img src="b.png"><p>after</p>`,
  "a flag's title in an option": `${HEAD}<select><option><svg><title>UK</title></svg></select><img src="b.png"><p>after</p>`,
  "20,000 nested elements": `${HEAD}${"<div>".repeat(20_000)}<img src="b.png"><p>after</p>`,
};

test("a scan keeps what the parser read before it stopped, and says it stopped", async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "lens-parser-")));
  const main = join(dir, "index.ts");
  writeFileSync(
    main,
    `import { analyzeLensDocument } from ${JSON.stringify(fileURLToPath(new URL("../../src/worker/lens-document.ts", import.meta.url)))};
export default { fetch: async (req) => { const html = await req.text(); return Response.json(await analyzeLensDocument(html, "https://shop.example/", html.length)); } };`,
  );
  const worker = await bootWorker({ config: { name: "lens-parser", main, compatibility_date: "2026-12-01" }, trigger: false });
  try {
    const scan = async (html: string) => {
      const res = await worker.fetch("/", { method: "POST", body: html });
      assert.equal(res.status, 200, `the scan threw on ${html.slice(HEAD.length, HEAD.length + 40)}`);
      return res.json();
    };
    const whole = await scan(PAGES.whole);
    assert.equal(whole.structured.parseError, undefined);
    assert.equal(whole.anatomy.imgTotal, 2);
    for (const [name, html] of Object.entries(PAGES).slice(1)) {
      const { anatomy, structured, markdown } = await scan(html);
      assert.match(structured.parseError, /^Parser error: /, name);
      assert.deepEqual([structured.title, structured.meta.description, anatomy.imgTotal], ["Shop", "Flags", 1], name);
      assert.match(markdown, /after/, name);
    }
  } finally {
    await worker.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});
