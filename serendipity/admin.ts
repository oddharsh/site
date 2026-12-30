import { secretMatches } from "../src/worker/lib/http.ts";

// The one gate for every secret-gated trigger (sync, sync-descriptions, enrich,
// tag). It reads the secret from the x-sync-key HEADER first, because the cron
// dispatches to /enrich and /tag over the wire and a secret in a query string
// lands in request logs; ?key= still works for a manual call.
export async function adminRefusal(request, env): Promise<Response | null> {
  const supplied = request.headers.get("x-sync-key") || new URL(request.url).searchParams.get("key");
  return env && (await secretMatches(supplied, env.SYNC_SECRET)) ? null : new Response("forbidden", { status: 403 });
}
