// ── tools/lib/cf.ts names the same resources the site config does ───────────
import { ROOT, assert, readFile, test } from "./contract-shared.ts";
import { CF_ACCOUNT, CF_ENTRY, D1, installedCfCommand } from "../lib/cf.ts";

// `cf d1 query` takes a database id where wrangler took the name, so the helper
// carries the ids. They are copies of cloudflare.config.ts's bindings, and a
// copy that drifts would point deploy:promote's changelog write at the wrong
// database. Read as text so this needs no wrangler to load the config.
test("every D1 id the cf helper names is the one cloudflare.config.ts binds", async () => {
  const config = await readFile(new URL("cloudflare.config.ts", ROOT), "utf8");
  assert.ok(Object.keys(D1).length >= 2, "the helper names no databases; this test has stopped checking anything");
  for (const [name, id] of Object.entries(D1)) {
    // includes() rather than match(), so a failure names the pair instead of
    // printing the whole config.
    assert.ok(config.includes(`bindings.d1({ name: "${name}", id: "${id}" })`), `${name} -> ${id} is not what cloudflare.config.ts binds`);
  }
  if (!process.env.CLOUDFLARE_ACCOUNT_ID) {
    assert.ok(config.includes(`accountId: "${CF_ACCOUNT}"`), "the helper's default account is not the site's");
  }
});

test("cf runs the root's exact, lockfile-pinned CLI under node", async () => {
  const manifest = JSON.parse(await readFile(new URL("package.json", ROOT), "utf8"));
  assert.match(manifest.devDependencies.cf, /^\d+\.\d+\.\d+(-[a-z]+\.\d+)?$/);
  const [cmd, argv] = installedCfCommand(["schema", "builds", "workers", "get"]);
  assert.equal(cmd, process.versions.bun ? "node" : process.execPath);
  assert.equal(CF_ENTRY, new URL("node_modules/cf/bin/cf", ROOT).pathname);
  assert.deepEqual(argv, [CF_ENTRY, "schema", "builds", "workers", "get"]);
});
