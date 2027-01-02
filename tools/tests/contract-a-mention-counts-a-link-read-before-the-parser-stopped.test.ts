// ── a link read before workerd's HTML parser stopped is still a link ─────────
// workerd's HTMLRewriter throws at a <title> or <style> inside a <select>, and a
// language menu whose options hold SVG flags has one. Until 2026-12-27 the throw
// dropped a mention whose link sat above that menu. Bun's reads on, so only
// workerd can fail this.
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { bootWorker } from "../lib/workerd-boot.ts";
import { assert, test } from "./contract-shared.ts";

const LINK = '<p><a href="https://aadhar.sh/writing/in-flux">in flux</a></p>';
const MENU = "<select><option><svg><title>UK</title></svg></option></select>";

test("a mention counts a link the parser read before it stopped, and fails when it read none", async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "webmention-parser-")));
  const main = join(dir, "index.ts");
  writeFileSync(
    main,
    `import { linkKind } from ${JSON.stringify(fileURLToPath(new URL("../../src/worker/webmention.ts", import.meta.url)))};
export default { fetch: async (req) => {
  try { return Response.json(await linkKind(await req.text(), "https://aadhar.sh/writing/in-flux", "https://them.example/post")); }
  catch (e) { return new Response(e.message, { status: 500 }); }
} };`,
  );
  const worker = await bootWorker({ config: { name: "webmention-parser", main, compatibility_date: "2026-12-01" }, trigger: false });
  try {
    const kind = async (html: string) => {
      const res = await worker.fetch("/", { method: "POST", body: html });
      return res.ok ? res.json() : (await res.text()).slice(0, 13);
    };
    assert.equal(await kind(LINK), "mention");
    assert.equal(await kind(LINK + MENU), "mention");
    assert.equal(await kind(MENU + LINK), "Parser error:");
    assert.equal(await kind(MENU), "Parser error:");
  } finally {
    await worker.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});
