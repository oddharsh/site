// ── a container that gets the checkout also gets bun's store ─────────────────
//
// bunfig.toml's globalStore (#1809, 2026-11-22) makes each
// node_modules/.bun/<pkg> an ABSOLUTE symlink into `bun pm cache` on the host.
// A container that mounts only the checkout sees node_modules full of links to
// a path it doesn't have. canary.yml's browser leg did that and failed with
// `Module not found "node_modules/playwright-core/cli.js"` every night from
// 2026-11-22, hiding the bun leg's red behind its own (gotcha 137). The links
// are absolute, so the store has to mount at its host path, not anywhere.
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { ROOT, assert, test } from "./contract-shared.ts";

const root = fileURLToPath(ROOT);
const read = (path: string) => readFileSync(`${root}${path}`, "utf8");

// Bun's YAML parser, spawned so the test runs under node --test too.
const yaml = (path: string) =>
  JSON.parse(
    execFileSync("bun", ["-e", "console.log(JSON.stringify(Bun.YAML.parse(require('node:fs').readFileSync(process.argv[1], 'utf8'))))", `${root}${path}`], {
      encoding: "utf8",
    }),
  );

type Step = { run?: string };
const stepsOf = (path: string): Step[] => {
  const doc = yaml(path);
  const jobs: Record<string, { steps?: Step[] }> = doc.jobs ?? {};
  return [...Object.values(jobs).flatMap((job) => job.steps ?? []), ...(doc.runs?.steps ?? [])];
};

const WORKFLOWS = readdirSync(`${root}.github/workflows`)
  .filter((name) => /\.ya?ml$/.test(name))
  .map((name) => `.github/workflows/${name}`);
const ACTIONS = readdirSync(`${root}.github/actions`).map((name) => `.github/actions/${name}/action.yml`);

const storeIsGlobal = (bunfig: string) => /^\s*globalStore\s*=\s*true\b/m.test(bunfig);
const startsContainer = (script: string) => /\b(?:docker|container) run\b/.test(script);
const mountsCheckout = (script: string) => /-v\s+"?(?:\$PWD|\$\{\{\s*github\.workspace\s*\}\}|\$GITHUB_WORKSPACE)[/"]?:/.test(script);

// The store mounts from a variable set to `$(bun pm cache)`, at the same path.
const mountsStore = (script: string) => {
  const name = script.match(/\b(\w+)=\$\(bun pm cache\)/)?.[1];
  if (name === undefined) return false;
  return new RegExp(String.raw`-v\s+"\$${name}:\$${name}(?::ro)?"`).test(script);
};

const CONTAINERS = [...WORKFLOWS, ...ACTIONS].flatMap((path) =>
  stepsOf(path)
    .map((step) => step.run ?? "")
    .filter(startsContainer)
    .map((script) => ({ path, script })),
);

test("every container that mounts the checkout mounts bun's store at its host path", () => {
  if (!storeIsGlobal(read("bunfig.toml"))) return;
  const checkouts = CONTAINERS.filter(({ script }) => mountsCheckout(script));
  assert.ok(checkouts.length > 0, "canary.yml's browser leg mounts the checkout; finding none means the scan broke");
  for (const { path, script } of checkouts) {
    assert.ok(
      mountsStore(script),
      `${path} starts a container with the checkout but not bun's store, so node_modules/.bun/* dangle inside it; add store=$(bun pm cache) and -v "$store:$store:ro"`,
    );
  }
});

const BEFORE = `docker run --rm --init --ipc=host \\
  -v "$PWD:/work" -v "$HOME/.bun/bin/bun:/usr/local/bin/bun:ro" \\
  -w /work "$BROWSER_IMAGE" bash -c 'bun node_modules/playwright-core/cli.js install chrome'`;
const AFTER = `store=$(bun pm cache)
docker run --rm --init --ipc=host \\
  -v "$PWD:/work" -v "$HOME/.bun/bin/bun:/usr/local/bin/bun:ro" \\
  -v "$store:$store:ro" \\
  -w /work "$BROWSER_IMAGE" bash -c 'bun node_modules/playwright-core/cli.js install chrome'`;

test("CONTROL: the leg as it failed is caught, and the fixed leg passes", () => {
  assert.equal(startsContainer(BEFORE) && mountsCheckout(BEFORE), true);
  assert.equal(mountsStore(BEFORE), false);
  assert.equal(mountsStore(AFTER), true);
});

test("CONTROL: a store mounted at another path doesn't count, since the links are absolute", () => {
  assert.equal(mountsStore(AFTER.replace('"$store:$store:ro"', '"$store:/root/.bun/install/cache:ro"')), false);
  assert.equal(mountsCheckout('docker run -v "$HOME/.bun/bin/bun:/usr/local/bin/bun:ro" img'), false);
});

test("CONTROL: globalStore reads off bunfig.toml's line, and a comment naming it doesn't count", () => {
  assert.equal(storeIsGlobal("[install]\nglobalStore = true\n"), true);
  assert.equal(storeIsGlobal("[install]\n# globalStore = true\n"), false);
});
