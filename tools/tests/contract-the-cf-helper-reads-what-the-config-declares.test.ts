// ── tools/lib/cf.ts names the same resources the site config does ───────────
import { ROOT, assert, readFile, readdir, test } from "./contract-shared.ts";
import { CF_ACCOUNT, CF_ENTRY, D1, cfCalls, installedCfCommand } from "../lib/cf.ts";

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

// Gotcha 38: `workers check` exits 0 under bun having profiled an idle Worker,
// and a dry run's gzip size feeds perf-history, so those two stay on node.
test("cf runs the root's exact, lockfile-pinned CLI under bun, and its two measurements under node", async () => {
  const manifest = JSON.parse(await readFile(new URL("package.json", ROOT), "utf8"));
  assert.match(manifest.devDependencies.cf, /^\d+\.\d+\.\d+(-[a-z]+\.\d+)?$/);
  const [cmd, argv] = installedCfCommand(["schema", "builds", "workers", "get"]);
  const bun = process.versions.bun ? process.execPath : "bun";
  const node = process.versions.bun ? "node" : process.execPath;
  assert.equal(cmd, bun);
  for (const args of [
    ["deploy", "--prebuilt", "--provision=false"],
    ["workers", "versions", "create", "--prebuilt"],
    ["workers", "versions", "check"],
  ]) {
    assert.equal(installedCfCommand(args)[0], bun, args.join(" "));
  }
  for (const args of [
    ["workers", "check", "--prebuilt"],
    ["--quiet", "workers", "check"],
    ["workers", "versions", "create", "--prebuilt", "--dry-run"],
  ]) {
    assert.equal(installedCfCommand(args)[0], node, args.join(" "));
  }
  assert.equal(installedCfCommand(["workers", "versions", "create", "--prebuilt", "--dry-run"], { runtime: "bun" })[0], bun);
  assert.equal(CF_ENTRY, new URL("node_modules/cf/bin/cf", ROOT).pathname);
  assert.deepEqual(argv, [CF_ENTRY, "schema", "builds", "workers", "get"]);
});

// Gotcha 50. cf renames subcommands between releases: 1.0.0-rc.7 dropped 5 that the
// account tools called on beta.12, and a workstation tool finds out only when
// somebody runs it. cf publishes its command tree as JSON, so a cf bump that
// breaks a caller fails here instead.
test("the cf call matcher reads the shapes tools use", () => {
  assert.deepEqual(cfCalls(`await cf(["d1", "query", databaseId, "--sql", sql]);`), [{ path: "d1 query", flags: ["sql"] }]);
  assert.deepEqual(cfCalls(`...installedCfCommand(["workers", "types", "--include-runtime=false"])`), [{ path: "workers types", flags: ["include-runtime"] }]);
  assert.deepEqual(cfCalls(`await cf("/accounts")`), []);
});

test("every cf command and flag a tool passes exists in the pinned cf", async () => {
  const manifest = JSON.parse(await readFile(new URL("node_modules/cf/dist/_meta/commands.json", ROOT), "utf8"));
  const flagsOf = new Map<string, Set<string>>(
    manifest.commands.map((c: { fullPath: string[]; options?: { name: string; alias?: string | string[] }[] }) => [
      c.fullPath.join(" "),
      new Set((c.options ?? []).flatMap((o) => [o.name, ...[o.alias ?? []].flat()])),
    ]),
  );
  const checked = new Set<string>();
  const missing: string[] = [];
  for (const dir of ["tools", "tools/lib"]) {
    for (const name of await readdir(new URL(`${dir}/`, ROOT))) {
      if (!name.endsWith(".ts")) continue;
      for (const { path, flags } of cfCalls(await readFile(new URL(`${dir}/${name}`, ROOT), "utf8"))) {
        checked.add(path);
        const known = flagsOf.get(path);
        if (!known) missing.push(`${dir}/${name}: cf ${path}`);
        else for (const flag of flags) if (!known.has(flag)) missing.push(`${dir}/${name}: cf ${path} --${flag}`);
      }
    }
  }
  assert.ok(checked.has("workers deployments create") && checked.has("d1 query"), "control: the scan found deploy:promote's and d1Rows' calls");
  assert.deepEqual(missing, [], "the pinned cf has no such command or flag. Find the new name with `bun run cf cli search` and update the caller.");
});
