// ── every wrangler config points at a file that exists ──────────────────────
import { ROOT, assert, existsSync, readFile, readdir, test } from "./contract-shared.ts";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import site, { WORKER_SOURCE } from "../../cloudflare.config.ts";

const ROOT_BUNDLE = site.worker.entrypoint;

// `main` is the one field in a wrangler config that names a path wrangler has
// to resolve itself, and it is the one field nothing here was checking.
//
// cal/wrangler.test.toml carried `main = "src/index.js"` from the TypeScript
// conversion until 2026-08-23 while its suite stayed green, because the Vitest
// pool resolves that specifier through Vite, which maps `.js` onto `.ts`. The
// pool never asks wrangler. So the config was broken for every real wrangler
// command and correct for the only consumer anybody ran, which is exactly the
// shape that survives review.
//
// Five of the six configs were updated by that conversion. The one that was not
// is the one no deploy path touches, so nothing failed. This is the check that
// turns "no deploy path touches it" from the reason it rotted into the reason
// it cannot rot again.
//
// Since 2026-09-02 that config has a real consumer: cal's suite boots it,
// through createTestHarness until 2026-12-05 and in bare workerd since, which
// bundles `main` from the config (cal/test/harness.ts). A wrong path fails the
// suite before it reaches this check.

/** Directories that hold a Worker config, discovered rather than listed, so a
 *  seventh Worker is covered by existing rather than by an edit here.
 *
 *  TWO FORMATS. `wrangler.{toml,jsonc}` is the settled one; `cloudflare.config.ts`
 *  is wrangler's experimental TypeScript config, which cf-garage moved to on
 *  2026-08-23 as the cheapest place to be wrong. Both are matched, because a
 *  check that only knows the old format stops covering a Worker on the day it
 *  migrates and says nothing. */
async function wranglerConfigs() {
  const found: any[] = [];
  const roots = ["."];
  for (const name of await readdir(new URL(".", ROOT), { withFileTypes: true })) {
    if (!name.isDirectory()) continue;
    if (["node_modules", ".git", ".build", ".cloudflare", ".wrangler", ".claude"].includes(name.name)) continue;
    roots.push(name.name);
  }
  for (const dir of roots) {
    const url = new URL(dir === "." ? "." : `${dir}/`, ROOT);
    let entries;
    try {
      entries = await readdir(url, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      if (!/^(wrangler[\w.-]*\.(toml|jsonc?)|cloudflare\.config\.(ts|mts|js|mjs))$/.test(entry.name)) continue;
      found.push({ dir, path: dir === "." ? entry.name : `${dir}/${entry.name}` });
    }
  }
  return found;
}

// TOML writes `main = "x"`, JSONC writes `"main": "x"`, and the TypeScript
// config renames the field to `entrypoint: "./x"`. One pattern reads all three,
// anchored at line start so the word inside a comment cannot match.
//
// THE RENAME IS THE TRAP, and the floor below is what caught it. A scanner
// keyed on `main` alone finds nothing in cloudflare.config.ts, skips the file
// without complaint, and reports a pass over one fewer Worker than it did the
// day before. That is this check's own failure mode, arriving within a day of
// it being written.
const ENTRY = /^\s*"?(?:main|entrypoint)"?\s*[:=]\s*"([^"]+)"/m;

test("every wrangler config's entry point resolves to a real file", async () => {
  const configs = await wranglerConfigs();

  // FLOOR. A scanner that matches nothing reports a pass, which is the failure
  // this repository has shipped three times. Six configs exist on 2026-10-16:
  // the root cloudflare.config.ts, cal's wrangler.test.toml and counter's
  // wrangler.jsonc, plus cf-garage, lens-reader and lwe-ask on
  // cloudflare.config.ts.
  assert.ok(configs.length >= 6, `found only ${configs.length} Worker configs; the scanner is broken`);

  const missing: any[] = [];
  let checked = 0;
  for (const { dir, path } of configs) {
    const source = await readFile(new URL(path, ROOT), "utf8");
    const match = ENTRY.exec(source);
    if (!match) continue; // a config may legitimately declare no main
    checked++;
    const declared = match[1];

    // The root cloudflare.config.ts points at `.build/worker/index.js`, which
    // the build BUNDLES from WORKER_SOURCE rather than commits, so the file to
    // check without running a build is that source entry. Any other `.build/`
    // path is a staged copy that mirrors its source path.
    const resolved = declared === ROOT_BUNDLE && dir === "." ? WORKER_SOURCE : declared.replace(/^\.\//, "").replace(/^\.build\//, "");
    const onDisk = new URL(dir === "." ? resolved : `${dir}/${resolved}`, ROOT);
    if (!existsSync(onDisk)) missing.push(`${path} → ${declared}`);
  }

  // A SECOND floor, on the extraction rather than the discovery. Finding six
  // files and reading an entry point out of five is the shape the rename would
  // have produced, and it is invisible to the count above.
  assert.ok(checked >= 6, `only ${checked} of ${configs.length} configs declared an entry point; expected at least 6`);
  assert.deepEqual(missing, [], `Worker entry points that do not exist:\n  ${missing.join("\n  ")}`);
});

test("Wrangler check follows every project's installed resolution", async () => {
  const dir = await mkdtemp(join(tmpdir(), "site-wrangler-check-"));
  const version = "4.129.1";
  const env = { ...process.env };
  delete env.WRANGLER_VERSION;
  const write = async (name, value) => {
    const dest = join(dir, name);
    await mkdir(dirname(dest), { recursive: true });
    await writeFile(dest, JSON.stringify(value));
  };
  const run = (status, pattern, extraEnv: Record<string, any> = {}) => {
    const result = spawnSync(process.execPath, [join(dir, "tools/check-wrangler.ts")], {
      // Per SPAWN, and not a claim about how long check-wrangler.ts takes:
      // this case runs it twenty-eight times, 2.7s under bun and 15s under
      // node (2026-09-27). It guards against a HANG, and a hang never
      // finishes, so 30s catches exactly what 5s caught and only waits
      // longer to say so. The suite runs its files in parallel since
      // 2026-09-10 and one spawn was measured past 5s under that load,
      // surfacing as `spawnSync ... ETIMEDOUT`, which reads like a broken
      // tool rather than a busy machine.
      cwd: tmpdir(),
      env: { ...env, ...extraEnv },
      encoding: "utf8",
      timeout: 30_000,
    });
    assert.equal(result.error, undefined);
    assert.equal(result.status, status, result.stdout + result.stderr);
    assert.match(result.stdout + result.stderr, pattern);
  };
  try {
    await mkdir(join(dir, "tools"));
    await writeFile(join(dir, "tools/check-wrangler.ts"), await readFile(new URL("tools/check-wrangler.ts", ROOT)));
    // The script reads the installed tarball's sha and lists manifests through
    // these helpers, so the scratch repository needs them beside the script or
    // every run dies on import.
    await mkdir(join(dir, "tools/lib"));
    for (const helper of ["tools/lib/wrangler-provenance.ts", "tools/lib/repo-files.ts"])
      await writeFile(join(dir, helper), await readFile(new URL(helper, ROOT)));
    const pkg = { type: "module", devDependencies: { wrangler: version }, workspaces: ["cal", "cf-garage", "lwe-ask"] };
    await write("package.json", pkg);
    const projects = ["cal", "cf-garage", "lwe-ask", "lens-reader", "nested/new project"];
    for (const project of projects) await write(`${project}/package.json`, {});
    execFileSync("git", ["init", "--quiet", dir]);
    execFileSync("git", ["-C", dir, "add", "package.json", ...projects.map((p) => `${p}/package.json`)]);
    // as the repo's own .gitignore does, so installs are never projects
    await writeFile(join(dir, ".gitignore"), "node_modules/\n");
    await write("node_modules/.bun/wrangler@current/node_modules/wrangler/package.json", { version });
    await symlink(".bun/wrangler@current/node_modules/wrangler", join(dir, "node_modules/wrangler"));
    run(0, /Wrangler/);

    await write("package.json", { ...pkg, catalog: { wrangler: version }, devDependencies: { wrangler: "catalog:" } });
    await write("cf-garage/package.json", { devDependencies: { wrangler: "catalog:" } });
    run(0, /Wrangler/);
    await write("cf-garage/package.json", { devDependencies: { wrangler: version } });
    run(1, /second Wrangler pin/);
    await write("package.json", { ...pkg, catalog: {}, devDependencies: { wrangler: "catalog:" } });
    run(1, /catalog.wrangler must declare an exact pin/);
    await write("cf-garage/package.json", {});
    await write("package.json", pkg);

    // EQUALITY: a project may name Wrangler as a devDependency only by the
    // root's exact string, which is how cf-garage gives the `cf` CLI a dev
    // server to delegate to. Anything else, and any other dependency kind,
    // fails. Both a newly tracked nested project and a standalone install join.
    for (const project of ["cal", "lens-reader", "nested/new project"]) {
      await write(`${project}/package.json`, { devDependencies: { wrangler: version } });
      run(0, /Wrangler/);
      for (const other of ["9.9.9", `^${version}`]) {
        await write(`${project}/package.json`, { devDependencies: { wrangler: other } });
        run(1, new RegExp(`${project}: declares Wrangler .* not the root pin`));
      }
      for (const kind of ["dependencies", "optionalDependencies", "peerDependencies"]) {
        await write(`${project}/package.json`, { [kind]: { wrangler: version } });
        run(1, new RegExp(`declares Wrangler under ${kind}`));
      }
      await write(`${project}/package.json`, {});
    }
    // A matching version in a second installation still isn't the root install.
    for (const localVersion of [version, "9.9.9"]) {
      await write("cal/node_modules/wrangler/package.json", { version: localVersion });
      run(1, /cal:.*must use the root Wrangler/);
      await rm(join(dir, "cal/node_modules/wrangler"), { recursive: true });
    }
    await symlink(join(dir, "node_modules/wrangler"), join(dir, "cal/node_modules/wrangler"));
    await write("node_modules/.bun/wrangler@unused/node_modules/wrangler/package.json", { version: "9.9.9" });
    run(0, /6 projects/); // Same physical install; the ignored, unused cache is not a consumer.
    // An untracked project is one `git add` from CI, so it counts (gotcha 91).
    await write("scratch/package.json", { devDependencies: { wrangler: "9.9.9" } });
    run(1, /scratch: declares Wrangler "9\.9\.9", which is not the root pin/);
    await rm(join(dir, "scratch"), { recursive: true });

    await write("node_modules/.bun/wrangler@current/node_modules/wrangler/package.json", { version: "9.9.9" });
    run(1, /installed.*9\.9\.9|resolves Wrangler.*9\.9\.9/);
    await write("node_modules/.bun/wrangler@current/node_modules/wrangler/package.json", { version });
    run(0, /6 projects/, { WRANGLER_VERSION: `v${version}` });
    run(1, /expected 9\.9\.9/, { WRANGLER_VERSION: "9.9.9" });
    await write("package.json", { ...pkg, devDependencies: { wrangler: `^${version}` } });
    run(1, /exact Wrangler version/);

    // COMMIT PINS, where the version field cannot tell two installs apart. Two
    // tarballs of workers-sdk main carry one version, the committed lockfile
    // names the pin on every checkout, and so until 2026-09-27 a stale install
    // passed this check: `expected` was the installed version, compared against
    // itself. The store path is what separates them, so each case below keeps
    // the version and the lockfile identical and varies only the path.
    const pin = (sha) => `https://pkg.pr.new/cloudflare/workers-sdk/wrangler@${sha}`;
    const store = (sha) => `.bun/wrangler@https+++pkg.pr.new+cloudflare+workers-sdk+wrangler@${sha}+496e088b118d3618/node_modules/wrangler`;
    const install = async (target) => {
      await rm(join(dir, "node_modules/wrangler"));
      await symlink(target, join(dir, "node_modules/wrangler"));
    };
    await write("package.json", { ...pkg, devDependencies: { wrangler: pin("3572193") } });
    await writeFile(join(dir, "bun.lock"), `"wrangler": ["wrangler@${pin("3572193")}", {}],\n`);
    for (const sha of ["3572193", "b168333"]) {
      await write(`node_modules/${store(sha)}/package.json`, { version });
    }
    await install(store("3572193"));
    run(0, /6 projects/);
    // The measured case: @b168333 on disk, @3572193 pinned and locked.
    await install(store("b168333"));
    run(1, /holds wrangler@b168333 \(4\.129\.1\) but package\.json pins @3572193.*rm -rf node_modules && bun install --frozen-lockfile/);
    // An install whose path names no commit cannot be matched, so it fails
    // rather than passing on the version alone.
    await install(".bun/wrangler@current/node_modules/wrangler");
    run(1, /names no workers-sdk commit/);
    // The lockfile check still stands on its own, with the install correct.
    await install(store("3572193"));
    await writeFile(join(dir, "bun.lock"), `"wrangler": ["wrangler@${pin("b168333")}", {}],\n`);
    run(1, /bun\.lock does not resolve wrangler/);
    await rm(join(dir, "bun.lock"));
    await install(".bun/wrangler@current/node_modules/wrangler");

    await write("package.json", pkg);
    await rm(join(dir, "lens-reader/package.json"));
    run(1, /ENOENT/); // A tracked manifest that cannot be read is not an empty project.
    await write("lens-reader/package.json", {});
    // A census that lists no root manifest fails rather than checking nothing.
    // Untracked files count, so it takes untracking and ignoring to get there.
    execFileSync("git", ["-C", dir, "rm", "--cached", "--quiet", "package.json"]);
    await writeFile(join(dir, ".gitignore"), "node_modules/\n/package.json\n");
    run(1, /no root package.json/);
    await writeFile(join(dir, ".gitignore"), "node_modules/\n");
    execFileSync("git", ["-C", dir, "add", "package.json"]);
    await rm(join(dir, ".git"), { recursive: true });
    run(1, /not a git repository/);
    await rm(join(dir, "node_modules/wrangler"));
    run(1, /bun install/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
