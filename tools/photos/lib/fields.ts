// tools/photos/lib/fields.ts: read one field of JSON that a photo probe, a
// sibling worker process or the pipeline wrote, and fail naming the file and
// the field when it isn't what the reader expects. The probes used to cast
// JSON.parse output straight to their row types, so a renamed field surfaced
// as NaN in a results table rather than as an error.
import { asNumber, asRecord, asText } from "../../../src/worker/lib/parse.ts";

const shown = (value: unknown): string => JSON.stringify(value) ?? "undefined";

export function recordAt(value: unknown, where: string): Record<string, unknown> {
  const rec = asRecord(value);
  if (rec === null) throw new Error(`${where} must be a JSON object, got ${shown(value)}`);
  return rec;
}

export function listAt(value: unknown, where: string): unknown[] {
  if (!Array.isArray(value)) throw new Error(`${where} must be a JSON array, got ${shown(value)}`);
  return value;
}

export function numberAt(rec: Record<string, unknown>, key: string, where: string): number {
  const n = asNumber(rec[key]);
  if (n === null) throw new Error(`${where}.${key} must be a finite number, got ${shown(rec[key])}`);
  return n;
}

export function textAt(rec: Record<string, unknown>, key: string, where: string): string {
  const s = asText(rec[key]);
  if (s === null) throw new Error(`${where}.${key} must be a non-empty string, got ${shown(rec[key])}`);
  return s;
}

export function flagAt(rec: Record<string, unknown>, key: string, where: string): boolean {
  const v = rec[key];
  if (v === true || v === false) return v;
  throw new Error(`${where}.${key} must be true or false, got ${shown(v)}`);
}

/** public/images/hashes.json's shape: stem to tier letter to 8-hex hash. */
export function tierMapAt(value: unknown, where: string): Record<string, Record<string, string>> {
  const map: Record<string, Record<string, string>> = {};
  for (const [stem, entry] of Object.entries(recordAt(value, where))) {
    const tiers: Record<string, string> = {};
    const rec = recordAt(entry, `${where} ${stem}`);
    for (const tier of Object.keys(rec)) tiers[tier] = textAt(rec, tier, `${where} ${stem}`);
    map[stem] = tiers;
  }
  return map;
}

/** An optional field: absent reads as undefined, present must be a number. */
export const optionalNumberAt = (rec: Record<string, unknown>, key: string, where: string): number | undefined =>
  rec[key] === undefined ? undefined : numberAt(rec, key, where);

export const optionalTextAt = (rec: Record<string, unknown>, key: string, where: string): string | undefined =>
  rec[key] === undefined ? undefined : textAt(rec, key, where);

export const optionalFlagAt = (rec: Record<string, unknown>, key: string, where: string): boolean | undefined =>
  rec[key] === undefined ? undefined : flagAt(rec, key, where);

/** One element of an array, where there is no key to name. */
export function textOf(value: unknown, where: string): string {
  const s = asText(value);
  if (s === null) throw new Error(`${where} must be a non-empty string, got ${shown(value)}`);
  return s;
}

export function numberOf(value: unknown, where: string): number {
  const n = asNumber(value);
  if (n === null) throw new Error(`${where} must be a finite number, got ${shown(value)}`);
  return n;
}
