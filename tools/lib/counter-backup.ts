// What `bun run counter:backup` (tools/counter-backup.ts) decides, apart from
// the export and the network: read the count out of the exported database, and
// say whether that file deserves to be kept.
import { DatabaseSync } from "node:sqlite";
import { asRecord } from "../../src/worker/lib/parse.ts";

// The furthest a good backup may sit from the live count, either way. The
// export reads cold storage and /hit?n=1 reads a KV mirror, so both trail the
// Durable Object: 1 visit apart on 2026-12-27, at 6,668.
export const COUNT_LAG_MAX = 100;

/**
 * A number as workerd stores it in a Durable Object's `_cf_KV` table: V8's
 * serialization, version 15. Decoded by hand because these tools run on Bun,
 * whose node:v8 reads JavaScriptCore's format and refuses V8's.
 * `I` is a zigzag varint (production's 6668 is FF0F499868), `N` a double.
 */
export function decodeStoredNumber(blob: Uint8Array): number {
  const refuse = (): never => {
    throw new Error(`the stored count is ${Buffer.from(blob).toString("hex")}, not a V8 version 15 number`);
  };
  if (blob[0] !== 0xff || blob[1] !== 0x0f) refuse();
  if (blob[2] === 0x4e && blob.length === 11) return new DataView(blob.buffer, blob.byteOffset, blob.byteLength).getFloat64(3, true);
  // An int32 takes 1 to 5 varint bytes, and only the last has its high bit clear.
  const varint = blob.subarray(3);
  if (blob[2] !== 0x49 || varint.length < 1 || varint.length > 5 || varint.findIndex((b) => b < 0x80) !== varint.length - 1) refuse();
  const zigzag = varint.reduce((sum, byte, i) => sum + (byte & 0x7f) * 2 ** (7 * i), 0);
  return zigzag % 2 === 0 ? zigzag / 2 : -(zigzag + 1) / 2;
}

/** The visit count in an exported "homepage-visits" database. */
export function readBackupCount(file: string): number {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const integrity = asRecord(db.prepare("PRAGMA integrity_check").get())?.integrity_check;
    if (integrity !== "ok") throw new Error(`${file} fails SQLite's integrity check: ${String(integrity)}`);
    const value = asRecord(db.prepare("SELECT value FROM _cf_KV WHERE key = 'n'").get())?.value;
    if (!(value instanceof Uint8Array)) throw new Error(`${file} holds no count under the key "n"`);
    const count = decodeStoredNumber(value);
    if (!Number.isSafeInteger(count) || count < 1) throw new Error(`${file} holds ${count}, which is not a visit count`);
    return count;
  } finally {
    db.close();
  }
}

/** `homepage-visits-<UTC time>-<count>.sqlite`. The count is in the name so a restore needs no decoder. */
export const backupName = (at: Date, count: number) => `homepage-visits-${at.toISOString().replace(/[:-]|\.\d+/g, "")}-${count}.sqlite`;

/** The highest count among a directory's backups, or null when it has none. */
export function highestBackup(names: string[]): number | null {
  const counts = names.flatMap((name) => /^homepage-visits-\d{8}T\d{6}Z-(\d+)\.sqlite$/.exec(name)?.slice(1).map(Number) ?? []);
  return counts.length === 0 ? null : Math.max(...counts);
}

/** Why this count must not be kept as a backup, or null when it's good. */
export function backupProblem({ count, live, previous }: { count: number; live: number; previous: number | null }): string | null {
  if (previous !== null && count < previous) {
    return `the export holds ${count}, below the ${previous} already backed up; the counter only climbs, so it has lost visits (docs/MAINTENANCE.md, "Back up the visitor counter")`;
  }
  if (Math.abs(live - count) > COUNT_LAG_MAX) {
    return `the export holds ${count} and the site shows ${live}, more than ${COUNT_LAG_MAX} apart; one of them is stale, so rerun in an hour`;
  }
  return null;
}
