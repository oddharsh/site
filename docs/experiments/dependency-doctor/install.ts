// bun install doctor: change one install setting per candidate, in a throwaway
// checkout, and time a from-scratch install.
//
//   git worktree add --detach /tmp/dd-install HEAD
//   bun docs/experiments/dependency-doctor/install.ts /tmp/dd-install     ROUNDS=5 by default
//
// Every timed install starts with node_modules removed from the root and every
// workspace, so it measures linking from the cache, which is what a new
// worktree pays. The shared cache (~/.bun/install/cache) is never cleared,
// because every checkout on the machine links into it; "cold" runs get a
// private empty cache through BUN_INSTALL_CACHE_DIR and download everything.
// Control: "baseline (repeat)".
// Oracle: after each candidate's last round, `bun run build` must stage the
// same .build/public bytes the baseline install does (phases.json excepted,
// since it records timings).
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const tree = process.argv[2];
if (!tree) throw new Error("usage: install.ts <throwaway checkout>");
const ROUNDS = Number(process.env.ROUNDS ?? 5);
const COLD_ROUNDS = Number(process.env.COLD_ROUNDS ?? 2);
const BUNFIG = readFileSync(join(tree, "bunfig.toml"), "utf8");
// The root and every workspace get their own node_modules under the isolated linker.
const WORKSPACES: string[] = JSON.parse(readFileSync(join(tree, "package.json"), "utf8")).workspaces;

type Candidate = { bunfig?: (text: string) => string; flags?: string[]; cold?: boolean; keepModules?: boolean };
const candidates: Record<string, Candidate> = {
  "baseline": {},
  "baseline (repeat)": {},
  "linker = hoisted": { bunfig: (text) => text.replace('linker = "isolated"', 'linker = "hoisted"') },
  "globalStore = false": { bunfig: (text) => text.replace("globalStore = true", "globalStore = false") },
  "--backend=hardlink": { flags: ["--backend=hardlink"] },
  "--backend=copyfile": { flags: ["--backend=copyfile"] },
  "--backend=symlink": { flags: ["--backend=symlink"] },
  "no-op (tree installed)": { keepModules: true },
  "cold cache": { cold: true },
  "cold cache, globalStore = false": { cold: true, bunfig: (text) => text.replace("globalStore = true", "globalStore = false") },
};

const run = (command: string, args: string[], env: Record<string, string> = {}) => {
  const started = performance.now();
  const result = spawnSync(command, args, { cwd: tree, env: { ...process.env, ...env }, encoding: "utf8", maxBuffer: 1 << 26 });
  if (result.status !== 0) throw new Error(`${command} ${args.join(" ")} exited ${result.status}: ${result.stderr.slice(-400)}`);
  return performance.now() - started;
};

const removeCache = (cache: string | undefined) => {
  if (cache) rmSync(cache, { recursive: true, force: true });
};

const removeModules = () => {
  for (const dir of [".", ...WORKSPACES]) rmSync(join(tree, dir, "node_modules"), { recursive: true, force: true });
};

// Bytes on disk, not apparent size, so a symlink or clone counts as what it costs.
const diskKiB = () => Number(spawnSync("du", ["-sk", "node_modules"], { cwd: tree, encoding: "utf8" }).stdout.split("\t")[0]);

const buildDigest = () => {
  run("bun", ["run", "build"], { BUILD_CACHE: "0" });
  const hash = createHash("sha256");
  const walk = (dir: string) => {
    for (const name of readdirSync(dir).sort()) {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) walk(path);
      else if (name !== "phases.json") hash.update(path.slice(tree.length)).update(readFileSync(path));
    }
  };
  walk(join(tree, ".build", "public"));
  return hash.digest("hex").slice(0, 16);
};

// Returns the private cache a cold install used, for the caller to remove: under
// globalStore, node_modules links into the store inside that cache, so the
// oracle build needs it to outlive the install.
const installOnce = (candidate: Candidate): { ms: number; cache?: string } => {
  writeFileSync(join(tree, "bunfig.toml"), candidate.bunfig ? candidate.bunfig(BUNFIG) : BUNFIG);
  if (!candidate.keepModules) removeModules();
  const env: Record<string, string> = {};
  if (candidate.cold) env.BUN_INSTALL_CACHE_DIR = mkdtempSync(join(tmpdir(), "dd-cold-cache-"));
  return { ms: run("bun", ["install", "--frozen-lockfile", ...(candidate.flags ?? [])], env), cache: env.BUN_INSTALL_CACHE_DIR };
};

const names = Object.keys(candidates);
const times = new Map<string, number[]>(names.map((name) => [name, []]));
installOnce(candidates.baseline); // warmup: page cache, a fully populated shared cache
for (let round = 0; round < ROUNDS; round++) {
  const shift = round % names.length;
  for (const name of [...names.slice(shift), ...names.slice(0, shift)]) {
    if (candidates[name].cold && round >= COLD_ROUNDS) continue;
    // The no-op candidate times an install over a tree the baseline just installed.
    if (candidates[name].keepModules) installOnce(candidates.baseline);
    const { ms, cache } = installOnce(candidates[name]);
    // A cold install links into its private cache, which is about to go.
    removeModules();
    removeCache(cache);
    times.get(name)?.push(ms);
  }
}

// One oracle pass per candidate, after the timing, so builds don't perturb it.
const sizes = new Map<string, number>();
const digests = new Map<string, string>();
for (const name of names) {
  if (candidates[name].keepModules) installOnce(candidates.baseline);
  const { cache } = installOnce(candidates[name]);
  sizes.set(name, diskKiB());
  digests.set(name, buildDigest());
  removeModules();
  removeCache(cache);
}
writeFileSync(join(tree, "bunfig.toml"), BUNFIG);
removeModules();
installOnce(candidates.baseline);

const median = (values: number[]) => values.toSorted((a, b) => a - b)[values.length >> 1];
const baseDigest = digests.get("baseline");
console.log(`bun ${spawnSync("bun", ["--version"], { encoding: "utf8" }).stdout.trim()}, ${ROUNDS} rounds (${COLD_ROUNDS} cold); ms medians (min-max)`);
for (const name of names) {
  const list = times.get(name) ?? [];
  const range = `${Math.min(...list).toFixed(0)}-${Math.max(...list).toFixed(0)}`;
  const same = digests.get(name) === baseDigest ? "build same" : `BUILD DIFFERS ${digests.get(name)}`;
  console.log(`${name.padEnd(34)}${median(list).toFixed(0).padStart(7)} (${range})`.padEnd(58) + `${String(sizes.get(name)).padStart(8)} KiB  ${same}`);
}
