// ── bun run counter:backup keeps only an export that matches the live count ──
// The database here is built the way workerd stores the counter: the blobs are
// the two values production's export held on 2026-12-27, when it read 6668.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { assert, test } from "./contract-shared.ts";
import { backupName, backupProblem, decodeStoredNumber, highestBackup, readBackupCount } from "../lib/counter-backup.ts";

const bytes = (hex: string) => new Uint8Array(Buffer.from(hex, "hex"));

function withDatabase(rows: [key: string, hex: string][], use: (file: string) => void) {
  const dir = mkdtempSync(join(tmpdir(), "counter-backup-"));
  try {
    const file = join(dir, "export.sqlite");
    const db = new DatabaseSync(file);
    db.exec("CREATE TABLE _cf_KV (key TEXT PRIMARY KEY, value BLOB) WITHOUT ROWID");
    for (const [key, hex] of rows) db.prepare("INSERT INTO _cf_KV VALUES (?, ?)").run(key, bytes(hex));
    db.close();
    use(file);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("a stored count decodes from both of V8's number tags", () => {
  assert.equal(decodeStoredNumber(bytes("ff0f499868")), 6668);
  assert.equal(decodeStoredNumber(bytes("ff0f4900")), 0);
  assert.equal(decodeStoredNumber(bytes("ff0f4901")), -1);
  assert.equal(decodeStoredNumber(bytes("ff0f49feffffff0f")), 2147483647);
  assert.equal(decodeStoredNumber(bytes("ff0f4e00000000000cba40")), 6668);
});

test("anything else is refused rather than read as a number", () => {
  // true, a cut varint, a trailing byte, an older version, nothing
  for (const hex of ["ff0f54", "ff0f4998", "ff0f49986800", "ff0e499868", ""]) {
    assert.throws(() => decodeStoredNumber(bytes(hex)), /not a V8 version 15 number/, hex);
  }
});

test("the count is read from the exported database, and an empty one is refused", () => {
  withDatabase(
    [
      ["n", "ff0f499868"],
      ["seeded", "ff0f54"],
    ],
    (file) => assert.equal(readBackupCount(file), 6668),
  );
  withDatabase([["seeded", "ff0f54"]], (file) => assert.throws(() => readBackupCount(file), /holds no count/));
  withDatabase([["n", "ff0f4900"]], (file) => assert.throws(() => readBackupCount(file), /holds 0, which is not a visit count/));
});

test("a backup is kept within 100 visits of the site and never below the last one", () => {
  assert.equal(backupProblem({ count: 6668, live: 6669, previous: null }), null);
  assert.equal(backupProblem({ count: 6668, live: 6768, previous: 6668 }), null);
  assert.equal(backupProblem({ count: 6668, live: 6568, previous: 6668 }), null);
  assert.match(String(backupProblem({ count: 6668, live: 6769, previous: null })), /holds 6668 and the site shows 6769/);
  assert.match(String(backupProblem({ count: 6668, live: 6567, previous: null })), /holds 6668 and the site shows 6567/);
  assert.match(String(backupProblem({ count: 6667, live: 6667, previous: 6668 })), /below the 6668 already backed up/);
});

test("the file name carries the count the next run compares against", () => {
  const name = backupName(new Date("2026-12-27T03:13:54.120Z"), 6668);
  assert.equal(name, "homepage-visits-20261227T031354Z-6668.sqlite");
  assert.equal(highestBackup([name, "homepage-visits-20261101T000000Z-5900.sqlite", ".partial-x", "notes.txt"]), 6668);
  assert.equal(highestBackup([".partial-x"]), null);
});
