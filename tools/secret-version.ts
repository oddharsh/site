// `bun run secret:version put <NAME>` and `bun run secret:version delete <NAME>`:
// a new version of the site Worker with one secret changed, left undeployed.
//
// This is what `wrangler versions secret put` and `delete` do (wrangler 4.175.0,
// read 2026-12-18): one PATCH to the latest version as a JSON merge patch. The
// API copies that version, applies the patch, and returns a version nobody is
// served until it's promoted. cf has no command for it: `cf workers secrets
// update` and `bulk-edit` call the script-level endpoints, which deploy the
// change at once.
//
// The value comes from stdin. A terminal gets a prompt that echoes nothing;
// a pipe (`openssl rand -hex 32 | bun run secret:version put SIGNING_SECRET`)
// is read whole. Either way trailing whitespace is cut, as wrangler cut it.
// Promote the printed version with `bun run deploy:promote --version <id>`,
// after reading gotcha 25.

import { asRecord, asText } from "../src/worker/lib/parse.ts";
import { CF_ACCOUNT, apiToken } from "./lib/cf.ts";

const SCRIPT = "aadhar-sh";
const API = process.env.CLOUDFLARE_API_BASE_URL || "https://api.cloudflare.com/client/v4";

type SecretChange = { name: string; value: string } | { name: string; value: null };

/** PATCH the latest version with one secret set or removed. Returns the new version's id. */
export async function patchSecret(
  change: SecretChange,
  { token, fetch = globalThis.fetch }: { token: string; fetch?: (url: string, init: RequestInit) => Promise<Response> },
): Promise<string> {
  const verb = change.value === null ? "Deleted" : "Updated";
  const url = `${API}/accounts/${CF_ACCOUNT}/workers/workers/${SCRIPT}/versions/latest`;
  const res = await fetch(url, {
    method: "PATCH",
    redirect: "error",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/merge-patch+json" },
    body: JSON.stringify({
      env: { [change.name]: change.value === null ? null : { type: "secret_text", text: change.value } },
      annotations: { "workers/message": `${verb} secret "${change.name}"` },
    }),
  });
  const body = asRecord(await res.json());
  const id = asText(asRecord(body?.result)?.id);
  if (!res.ok || body?.success !== true || !id) {
    throw new Error(`PATCH ${url} returned ${res.status}: ${JSON.stringify(body?.errors ?? body)}`);
  }
  return id;
}

async function readSecret(name: string): Promise<string> {
  if (!process.stdin.isTTY) return (await Bun.stdin.text()).trimEnd();
  process.stderr.write(`Enter a secret value for ${name}: `);
  process.stdin.setRawMode(true);
  let value = "";
  for await (const chunk of process.stdin) {
    for (const char of String(chunk)) {
      if (char === "\u0003") process.exit(130);
      if (char === "\r" || char === "\n") {
        process.stdin.setRawMode(false);
        process.stderr.write("\n");
        return value.trimEnd();
      }
      value = char === "\u007f" ? value.slice(0, -1) : value + char;
    }
  }
  throw new Error("stdin closed before a newline");
}

if (import.meta.main) {
  const [action, name] = process.argv.slice(2);
  if ((action !== "put" && action !== "delete") || !name) {
    console.error("usage: bun run secret:version put <NAME>   (value on stdin)");
    console.error("       bun run secret:version delete <NAME>");
    process.exit(2);
  }
  const change: SecretChange = action === "put" ? { name, value: await readSecret(name) } : { name, value: null };
  if (change.value === "") {
    console.error(`refusing to set ${name} to an empty string; use \`delete\` to remove it`);
    process.exit(2);
  }
  const id = await patchSecret(change, { token: await apiToken() });
  console.log(`${action === "put" ? "Set" : "Deleted"} ${name} in version ${id}, not deployed.`);
  console.log(`Promote it with \`bun run deploy:promote --version ${id}\` after reading gotcha 25.`);
}
