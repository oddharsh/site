// What a check-minify-diff record says about the build it read, so `diff` can
// refuse a comparison that is wrong by construction (gotcha 123). Build step
// 5e mints class names from the shipped scripts, so two builds with different
// picks serve different class names on every page. Only a `--classes` record
// reads those names back to the authored ones; without it, every page differs.
import { createHash } from "node:crypto";

/** Written beside a record's page files. Not `.json`, since `diff` reads every `.json` there as a page. */
export const RECORD_META = "record.meta";

export type RecordMeta = { classes: boolean; classMap: string | null };

/** `classMapText` is .build/class-names.json as the record read it, or null when the build had none. */
export function recordMeta(classes: boolean, classMapText: string | null): RecordMeta {
  const classMap = classMapText === null ? null : createHash("sha256").update(classMapText).digest("hex").slice(0, 16);
  return { classes, classMap };
}

/**
 * Why these records can't be compared, or null when they can. A record from
 * before the meta file existed passes as null: the check covers what it can see.
 */
export function classTrap(records: Array<{ dir: string; meta: RecordMeta | null }>): string | null {
  const known = records.filter((r): r is { dir: string; meta: RecordMeta } => r.meta !== null);
  const maps = new Set(known.map((r) => r.meta.classMap));
  if (maps.size < 2) return null;
  const plain = known.filter((r) => !r.meta.classes).map((r) => r.dir);
  if (plain.length === 0) return null;
  return `these records come from builds with different class maps, and ${plain.join(", ")} ran without --classes, so every page would differ at a renamed class. Record every dir with --classes (gotcha 123).`;
}
