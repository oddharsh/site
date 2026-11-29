#!/usr/bin/env bun
// Connect the auxiliary Workers to Workers Builds with Cloudflare's `cf` CLI,
// using the settings docs/MAINTENANCE.md declares ("Auxiliary Workers deploy
// themselves"). Workstation only, like infra:apply: it needs a credential that
// can write Workers Builds configuration, and CI's token must stay read-only.
//
//   bun tools/aux-builds.ts            plan: print what would change
//   bun tools/aux-builds.ts --apply    create missing triggers, fix drifted watch paths
//
// Log in first (`bun run cf auth login`) or export a token with "Workers Builds
// Configuration: Edit" as CLOUDFLARE_API_TOKEN. cf runs through tools/lib/cf.ts. Each Worker
// borrows the repository connection and build token from aadhar-sh's existing
// production trigger, so the repo connection the site already uses is reused.
// A Worker that already has a trigger only has its watch paths brought in line
// with WORKERS below, so a re-run is safe.

import { cf } from "./lib/cf.ts";

const APPLY = process.argv.includes("--apply");

const DEPLOY = "bash .github/deploy-wrangler.sh deploy --x-provision=false --x-auto-create=false";
const SHARED = ["src/worker/lib/*"];
const WORKERS = [
  { name: "cf-garage", dir: "cf-garage", paths: ["cf-garage/*", ...SHARED] },
  { name: "lwe-ask", dir: "lwe-ask", paths: ["lwe-ask/*", ...SHARED] },
  { name: "lens-reader", dir: "lens-reader", paths: ["lens-reader/*", ...SHARED] },
  { name: "aadhar-counter", dir: "counter", paths: ["counter/*", "cal/src/ledger.ts", ...SHARED] },
];

async function tagOf(name: string): Promise<string> {
  const found: any[] = (await cf(["workers", "scripts", "search", "--name", name])) ?? [];
  const hit = found.find((s) => (s.script_name ?? s.name) === name);
  if (!hit) throw new Error(`no Worker named ${name} on this account`);
  return hit.id ?? hit.tag;
}

const triggersOf = async (tag: string) => (await cf(["builds", "triggers", "list", "--external-script-id", tag])) ?? [];

const site = (await triggersOf(await tagOf("aadhar-sh"))).find((t) => t.branch_includes?.includes("production"));
const repoConnection = site?.repo_connection_uuid ?? site?.repo_connection?.repo_connection_uuid;
const buildToken = site?.build_token_uuid ?? site?.build_token?.build_token_uuid;
if (!repoConnection || !buildToken) {
  throw new Error("could not read the repo connection and build token from aadhar-sh's production trigger");
}

for (const w of WORKERS) {
  const tag = await tagOf(w.name);
  const triggers: any[] = await triggersOf(tag);
  if (triggers.length) {
    // An existing trigger keeps every setting but its watch paths. Those are
    // the part that drifts: a Worker that gains an import from outside its
    // directory has to watch that path too, or a change there never redeploys
    // it. aadhar-counter went on watching a deleted file this way (2026-11-29).
    const production = triggers.filter((t) => t.branch_includes?.includes("production"));
    if (production.length !== 1) throw new Error(`${w.name}: expected one production trigger, found ${production.length}`);
    const [trigger] = production;
    const live: string[] = trigger.path_includes ?? [];
    const declared = new Set(w.paths);
    if (live.length === declared.size && live.every((p) => declared.has(p))) {
      console.log(`${w.name}: watches ${w.paths.join(", ")}, as declared`);
      continue;
    }
    if (!APPLY) {
      console.log(`${w.name}: would change the watch paths from ${live.join(", ")} to ${w.paths.join(", ")}`);
      continue;
    }
    // A PATCH: every other field of the trigger is left as it is.
    await cf(["builds", "triggers", "update", trigger.trigger_uuid, "--path-includes", ...w.paths]);
    console.log(`${w.name}: now watches ${w.paths.join(", ")}`);
    continue;
  }
  const create = [
    "builds",
    "triggers",
    "create",
    "--trigger-name",
    `${w.name} production`,
    "--external-script-id",
    tag,
    "--repo-connection-uuid",
    repoConnection,
    "--build-token-uuid",
    buildToken,
    "--root-directory",
    ".",
    "--build-command",
    "",
    "--deploy-command",
    DEPLOY,
    "--branch-includes",
    "production",
    "--branch-excludes",
    "--path-includes",
    ...w.paths,
    "--path-excludes",
  ];
  const vars = JSON.stringify({
    SKIP_DEPENDENCY_INSTALL: { value: "true", is_secret: false },
    WRANGLER_CWD: { value: w.dir, is_secret: false },
  });
  if (!APPLY) {
    console.log(`${w.name}: would create a production trigger watching ${w.paths.join(", ")} with WRANGLER_CWD=${w.dir}`);
    continue;
  }
  const trigger = await cf(create);
  const uuid = trigger?.trigger_uuid ?? trigger?.uuid;
  if (!uuid) throw new Error(`${w.name}: trigger created but no uuid came back; set its variables in the dashboard`);
  await cf(["builds", "triggers", "environment-variables", "upsert", uuid, "--body", vars]);
  console.log(`${w.name}: created trigger ${uuid}`);
}
if (!APPLY) console.log("\nPlan only. Re-run with --apply to make these changes.");
