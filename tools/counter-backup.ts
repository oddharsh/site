// Back up the homepage visitor count: `bun run counter:backup`.
//
//   bun run counter:backup                 # into ~/Backups/aadhar.sh/counter
//   bun run counter:backup -- --dir <dir>
//
// Exports the "homepage-visits" Durable Object with cf, checks the count in it
// against the live site and the last backup, and keeps the file only if both
// agree. Cloudflare can already rewind the object 30 days; this copy is for
// what that can't undo: an older mistake, or losing the namespace.
//
// Runs from a workstation logged in with `bun run cf auth login`. The export
// needs edit access to aadhar-counter, and CI's token is read-only.
//
// It never exports "coffee-ledger", the other object in this class: that one
// holds guests' names and email addresses.
//
// Exit 0 when a backup was kept, 1 when the export wasn't fit to keep.
import { mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { asNumber, asRecord } from "../src/worker/lib/parse.ts";
import { cf } from "./lib/cf.ts";
import { backupName, backupProblem, highestBackup, readBackupCount } from "./lib/counter-backup.ts";

const { values } = parseArgs({
  options: {
    dir: { type: "string", default: join(homedir(), "Backups", "aadhar.sh", "counter") },
    origin: { type: "string", default: "https://aadhar.sh" },
  },
});

const dir = resolve(values.dir);
mkdirSync(dir, { recursive: true });
const previous = highestBackup(readdirSync(dir));
// Inside `dir`, so keeping the file is a rename on one filesystem.
const scratch = mkdtempSync(join(dir, ".partial-"));
try {
  const file = join(scratch, "export.sqlite");
  const target = ["--worker", "aadhar-counter", "--class", "Counter", "--name", "homepage-visits", "--output", file];
  const exported = asRecord(await cf(["durable-objects", "export", ...target]));
  // cf exits 0 on a partial export and says so only here.
  if (exported?.incomplete !== false) throw new Error("cf reported an incomplete export; rerun in a few minutes");
  const count = readBackupCount(file);

  const response = await fetch(new URL("/hit?n=1", values.origin), { signal: AbortSignal.timeout(10_000) });
  const live = asNumber(asRecord(await response.json())?.n);
  if (live === null) throw new Error(`${values.origin}/hit?n=1 answered ${response.status} with no count to compare against`);

  const problem = backupProblem({ count, live, previous });
  if (problem !== null) throw new Error(problem);

  const kept = join(dir, backupName(new Date(), count));
  renameSync(file, kept);
  console.log(`counter:backup: kept ${count} visits (the site shows ${live}) in ${kept}`);
} catch (error) {
  console.error(`counter:backup: kept nothing. ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
