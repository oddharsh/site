#!/usr/bin/env bun
// Plan or apply auxiliary Workers Builds settings using the repository's cf.
// CI credentials are read-only. --apply requires Workers Builds Configuration:
// Edit and only connects missing Workers or updates existing watch paths.
// Deploy command drift is reported for a separate dashboard cutover.
import { cf } from "./lib/cf.ts";

const APPLY = process.argv.includes("--apply");
const DEPLOY_CF = "bash .github/deploy-cf.sh deploy --provision=false";
const SHARED = ["src/worker/lib/*"];
const WORKERS = [
  { name: "cf-garage", dir: "cf-garage", paths: ["cf-garage/*", ...SHARED] },
  { name: "lwe-ask", dir: "lwe-ask", paths: ["lwe-ask/*", ...SHARED] },
  { name: "lens-reader", dir: "lens-reader", paths: ["lens-reader/*", ...SHARED] },
  { name: "aadhar-counter", dir: "counter", paths: ["counter/*", "cal/src/ledger.ts", ...SHARED] },
];

type BuildConfig = {
  git_repository?: {
    branch?: string;
    provider_type?: string;
    provider_account_id?: string;
    provider_account_name?: string;
    repo_id?: string;
    repo_name?: string;
    grant_id?: string;
  };
  production_settings?: { build_token_uuid?: string; deploy_command?: string; path_includes?: string[] };
};

async function tagOf(name: string): Promise<string> {
  const found: { script_name?: string; name?: string; id?: string; tag?: string }[] = (await cf(["workers", "scripts", "search", "--name", name])) ?? [];
  const hit = found.find((script) => (script.script_name ?? script.name) === name);
  const tag = hit?.id ?? hit?.tag;
  if (!tag) throw new Error(`no Worker named ${name} on this account`);
  return tag;
}

async function buildConfig(tag: string): Promise<BuildConfig | null> {
  try {
    return await cf(["builds", "workers", "get", tag]);
  } catch (error) {
    // 12040 means the Worker exists but has no build configuration. Surface
    // permission, network and other failures without trying to create anything.
    if (error instanceof Error && /\[12040\].*No build configuration associated/.test(error.message)) return null;
    throw error;
  }
}

const site = await buildConfig(await tagOf("aadhar-sh"));
const repository = site?.git_repository;
const token = site?.production_settings?.build_token_uuid;
if (repository?.branch !== "production" || !repository.provider_type || !repository.provider_account_id || !repository.repo_id || !token) {
  throw new Error("could not read the repository connection and build token from aadhar-sh's production build configuration");
}

for (const worker of WORKERS) {
  const tag = await tagOf(worker.name);
  const config = await buildConfig(tag);
  if (config) {
    const production = config.production_settings;
    if (config.git_repository?.branch !== "production" || !production) throw new Error(`${worker.name}: expected a production build configuration`);
    if (production.deploy_command?.trim() !== DEPLOY_CF) {
      console.log(
        `${worker.name}: deploy command is ${JSON.stringify(production.deploy_command)}, declared ${JSON.stringify(DEPLOY_CF)} with WORKER_DIR=${worker.dir}; change both in the dashboard`,
      );
    }
    const live = production.path_includes ?? [];
    const declared = new Set(worker.paths);
    if (live.length === declared.size && new Set(live).size === declared.size && live.every((path) => declared.has(path))) {
      console.log(`${worker.name}: watches ${worker.paths.join(", ")}, as declared`);
      continue;
    }
    if (!APPLY) {
      console.log(`${worker.name}: would change the watch paths from ${live.join(", ")} to ${worker.paths.join(", ")}`);
      continue;
    }
    await cf(["builds", "workers", "edit", tag, "--body", JSON.stringify({ production_settings: { path_includes: worker.paths } })]);
    console.log(`${worker.name}: now watches ${worker.paths.join(", ")}`);
    continue;
  }
  if (!APPLY) {
    console.log(`${worker.name}: would create a production trigger watching ${worker.paths.join(", ")} with WORKER_DIR=${worker.dir}`);
    continue;
  }
  const body = {
    script_tag: tag,
    git_repository: repository,
    previews_enabled: false,
    production_settings: {
      build_token_uuid: token,
      root_directory: ".",
      build_command: "",
      deploy_command: DEPLOY_CF,
      path_includes: worker.paths,
      path_excludes: [],
      environment_variables: {
        SKIP_DEPENDENCY_INSTALL: { value: "true", is_secret: false },
        WORKER_DIR: { value: worker.dir, is_secret: false },
      },
    },
  };
  await cf(["builds", "workers", "create", tag, "--body", JSON.stringify(body)]);
  console.log(`${worker.name}: created production build configuration`);
}
if (!APPLY) console.log("\nPlan only. Re-run with --apply to make these changes.");
