// sql-statements.ts: split a migration file into the statements a D1 batch()
// takes, one prepare() each. wrangler's unstable_splitSqlQuery did this until
// 2026-12-07; this keeps its output for every file in migrations/ and
// serendipity/migrations/ (tools/tests/contract-a-migration-splits-into-its-statements.test.ts),
// so wrangler leaves the seeding path as a library.
//
// A statement ends at a semicolon outside a string, a quoted identifier and a
// comment. Each comes back trimmed, without its semicolon, and with any comment
// before it, as wrangler returned it. One holding only comments is dropped.
//
// CREATE TRIGGER is refused rather than split: its BEGIN ... END body holds
// semicolons that do not end it, and no migration here has one. Adding that
// grammar waits for the first trigger.

// The character that closes each opening quote. SQLite reads '...' as a string
// and "...", `...` and [...] as identifiers; a doubled closer escapes itself.
const CLOSERS: Readonly<Record<string, string>> = { "'": "'", '"': '"', "`": "`", "[": "]" };
const STATEMENTS_MAX = 10_000;

export function sqlStatements(sql: string): string[] {
  const statements: string[] = [];
  let start = 0;
  let hasToken = false;
  const close = (end: number) => {
    const statement = sql.slice(start, end).trim();
    if (hasToken) {
      if (/\bCREATE\s+(TEMP\s+|TEMPORARY\s+)?TRIGGER\b/i.test(statement)) {
        throw new Error(`sql-statements: a CREATE TRIGGER body needs BEGIN ... END splitting, which this does not do: ${statement.slice(0, 80)}`);
      }
      statements.push(statement);
      if (statements.length > STATEMENTS_MAX) throw new Error(`sql-statements: more than ${STATEMENTS_MAX} statements`);
    }
    hasToken = false;
  };
  let i = 0;
  while (i < sql.length) {
    const char = sql[i];
    const next = sql[i + 1];
    if (char === "-" && next === "-") {
      const newline = sql.indexOf("\n", i);
      i = newline === -1 ? sql.length : newline + 1;
    } else if (char === "/" && next === "*") {
      const end = sql.indexOf("*/", i + 2);
      if (end === -1) throw new Error("sql-statements: a /* comment never closes");
      i = end + 2;
    } else if (char in CLOSERS) {
      const closer = CLOSERS[char];
      let j = i + 1;
      for (;;) {
        j = sql.indexOf(closer, j);
        if (j === -1) throw new Error(`sql-statements: a ${char} quote at offset ${i} never closes`);
        if (sql[j + 1] === closer && closer !== "]") j += 2;
        else break;
      }
      hasToken = true;
      i = j + 1;
    } else if (char === ";") {
      close(i);
      start = i + 1;
      i += 1;
    } else {
      if (!/\s/.test(char)) hasToken = true;
      i += 1;
    }
  }
  close(sql.length);
  return statements;
}
