// Cloudflare's `cf` CLI, for the account work tools do from a workstation:
// reading and moving deployments, querying D1, writing KV, Browser Run
// and Workers Builds configuration. Account tools and publishing resolve the
// same installed cf from bun.lock.
// Log in once with `bun run cf auth login` (tools/cf.ts), or export
// CLOUDFLARE_API_TOKEN.
//
// Every call runs from a temp directory: cf loads ./cloudflare.config.ts from
// its working directory, and none of these commands need the site's config.
// The account therefore comes from CLOUDFLARE_ACCOUNT_ID, defaulting to the
// accountId in cloudflare.config.ts.
//
// The commands here are thin API wrappers, so their JSON is the Cloudflare API
// response, not wrangler's reshaped output. Callers normalize field names.

import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { asRecord, asText } from "../../src/worker/lib/parse.ts";
import { cliErrorLines } from "./cli-error.ts";

export const CF_ACCOUNT = process.env.CLOUDFLARE_ACCOUNT_ID || "1c99acdb6141579023fb97d24261ea58";

const exec = promisify(execFile);

// Resolved from this file, so the caller's directory never picks the cf.
const REPO = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
export const CF_ENTRY = join(REPO, "node_modules", "cf", "bin", "cf");

// The two measurements stay on node (gotcha 38). `workers check` profiles an
// idle Worker under bun and exits 0. A dry run prints the gzip size that
// perf-history keeps, and bun's zlib reads about 1.8 KiB smaller.
const needsNode = (args: string[]) =>
  args.includes("--dry-run") ||
  args
    .filter((a) => !a.startsWith("-"))
    .slice(0, 2)
    .join(" ") === "workers check";

/** [command, argv] for the tree's pinned cf: under bun, or node for a measurement. */
export function installedCfCommand(args: string[] = [], opts: { runtime?: "bun" | "node" } = {}): [cmd: string, argv: string[]] {
  const running = process.versions.bun ? "bun" : "node";
  const wanted = opts.runtime ?? (needsNode(args) ? "node" : "bun");
  return [wanted === running ? process.execPath : wanted, [CF_ENTRY, ...args]];
}

export type CfCall = { path: string; flags: string[] };

/** Every cf call a tool's source writes as an array literal: its leading words
 *  and its flags. The contract suite holds these to the pinned cf, and
 *  whats-new.ts lists what a bump did to them first. */
export function cfCalls(source: string): CfCall[] {
  return [...source.matchAll(/\b(?:cf|cfOrDie|installedCfCommand)\(\[((?:\s*"[a-z0-9-]+",?)+)([^\n]*)/g)].map(([, head, rest]) => {
    const words = [...head.matchAll(/"([a-z0-9-]+)"/g)].map((m) => m[1]);
    const firstFlag = words.findIndex((w) => w.startsWith("--"));
    const path = firstFlag === -1 ? words : words.slice(0, firstFlag);
    const flags = [...(head + rest).matchAll(/"--([a-z0-9-]+)(?:=[^"]*)?"/g)].map((m) => m[1]);
    return { path: path.join(" "), flags };
  });
}

/** Run cf and return its parsed JSON, unwrapped from an API envelope if one
 *  comes back. Throws with cf's own stderr, never a spawn dump. */
export async function cf(args: string[], { maxBuffer = 64 * 1024 * 1024 } = {}) {
  const [cmd, argv] = installedCfCommand(args);
  let stdout: string;
  try {
    ({ stdout } = await exec(cmd, argv, {
      cwd: tmpdir(),
      env: { ...process.env, CLOUDFLARE_ACCOUNT_ID: CF_ACCOUNT, NO_COLOR: "1" },
      maxBuffer,
    }));
  } catch (e: any) {
    // stderr's first real lines, colour codes off.
    const said = cliErrorLines(e).join("\n    ");
    throw new Error(`cf ${args.slice(0, 3).join(" ")} failed:\n    ${said}`, { cause: e });
  }
  if (!stdout.trim()) return null;
  let parsed: any;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    throw new Error(`cf ${args.slice(0, 3).join(" ")} printed something other than JSON:\n${stdout.slice(0, 500)}`);
  }
  // cf prints the API's `result` already; unwrap a whole envelope if one comes.
  return parsed?.result ?? parsed;
}

// cf prints no token, so this reads the profile file `cf auth whoami` names
// in authSource. whoami runs first because it refreshes an expired login and
// writes the new token back to that file (cf 1.1.0, read 2026-12-18). One
// spawn per run: the Workers AI evals fetch the token before timing any call.
/** CLOUDFLARE_API_TOKEN, or the token behind `cf auth login`. Throws when there is neither. */
export async function apiToken(): Promise<string> {
  if (process.env.CLOUDFLARE_API_TOKEN) return process.env.CLOUDFLARE_API_TOKEN;
  const whoami = await cf(["auth", "whoami"]);
  const profile = /^OAuth token from (.+\.json)$/.exec(String(whoami?.authSource))?.[1];
  if (!whoami?.tokenValid || !profile) {
    throw new Error(`no CLOUDFLARE_API_TOKEN, and cf has no valid OAuth login (authSource: ${whoami?.authSource}); run \`bun run cf auth login\``);
  }
  const token = asText(asRecord(JSON.parse(await readFile(profile, "utf8")))?.oauth_token);
  if (!token) {
    throw new Error(`${profile} holds no oauth_token (a keyring login encrypts it); export CLOUDFLARE_API_TOKEN instead`);
  }
  return token;
}

/** SQL API rows from CLOUDFLARE_ACCOUNT_ID's account, in the JSON format shared by all datasets. */
export async function analyticsRows(query: string) {
  const result = await cf(["sql", "query", `${query} FORMAT JSON`]);
  if (!Array.isArray(result?.data)) throw new Error("Cloudflare SQL: no rows array in the response");
  return result.data;
}

/** Rows from one D1 statement, by database id. The API answers one result
 *  object per statement, the same shape `wrangler d1 execute --json` printed. */
export async function d1Rows(databaseId: string, sql: string) {
  const out = await cf(["d1", "query", databaseId, "--sql", sql]);
  const first = Array.isArray(out) ? out[0] : out;
  if (!first || !Array.isArray(first.results)) throw new Error(`cf d1 query returned no results array for: ${sql.slice(0, 60)}`);
  return first.results;
}

// The D1 databases tools read, from cloudflare.config.ts's bindings. Named here
// because `cf d1 query` takes the id, where wrangler resolved the name.
export const D1 = Object.freeze({
  "aadhar-restore": "88c8daf1-3a36-4f8e-a2ad-dba8a74e1b9f",
  serendipity: "d3aa3215-17c3-4389-b224-cf465ddbb786",
});
