// upstream-surface.ts: the parts of a published package that declare what a
// caller can set, as plain text that diffs line by line.
//
// Release notes are what a maintainer chose to mention. The declarations a
// package ships are what it does. Measured 2026-12-26 on the open bumps:
// Bun 1.5.0's GitHub release body never mentions Bun.diff, which its types
// declare, and workerd's bodies are 95 bytes that say nothing, while its flag
// table gained a default that turns on 2027-01-26. So tools/whats-new.ts diffs
// this text between two versions and prints the notes beside it.
//
// Pure, and free of Bun globals, because the contract suite also runs on node.

import { asList, asRecord, asScalarText, asText } from "../../src/worker/lib/parse.ts";

/** One setting a catalogue declares: a command, an option, a config key. */
export type Row = {
  /** the setting this one belongs to, so a new command can stand for its options */
  parent: string | null;
  /** type, whether it's required, and its default */
  signature: string;
  why: string;
};

export type Surface = { kind: "settings"; rows: Map<string, Row> } | { kind: "api" | "notes"; text: string };

const oneLine = (value: unknown) =>
  asScalarText(value ?? "")
    .replace(/\s+/g, " ")
    .trim();

const signatureOf = (type: unknown, declared: Record<string, unknown>) =>
  [oneLine(type), declared.required === true ? "required" : "", declared.default === undefined ? "" : `default=${JSON.stringify(declared.default)}`]
    .filter(Boolean)
    .join(" ");

/** A catalogue that parses to nothing has changed format, and two of those
 *  would compare equal and read as a quiet release. */
function someRows(rows: Map<string, Row>, path: string): Map<string, Row> {
  if (!rows.size) throw new Error(`${path} parsed to 0 settings; its format moved, so update the reader in tools/lib/upstream-surface.ts`);
  return rows;
}

/** Every command and option in `cf`'s dist/_meta/*.json. */
export function commandRows(json: string): Map<string, Row> {
  const rows = new Map<string, Row>();
  for (const entry of asList(asRecord(JSON.parse(json))?.commands)) {
    const command = asRecord(entry);
    const name = asText(command?.command);
    if (!command || !name) continue;
    rows.set(name, { parent: null, signature: "", why: oneLine(command.summary ?? command.description) });
    for (const item of [...asList(command.arguments), ...asList(command.options)]) {
      const option = asRecord(item);
      if (!option) continue;
      const label = option.position === undefined ? `--${oneLine(option.name)}` : `<${oneLine(option.name)}>`;
      rows.set(`${name} ${label}`, { parent: name, signature: signatureOf(option.type, option), why: oneLine(option.description) });
    }
  }
  return rows;
}

/** Every property in a JSON Schema, keyed by the definition that owns it. */
export function schemaRows(json: string): Map<string, Row> {
  const rows = new Map<string, Row>();
  const visit = (node: unknown, parent: string | null) => {
    const schema = asRecord(node);
    if (!schema) return;
    for (const [name, raw] of Object.entries(asRecord(schema.properties) ?? {})) {
      const property = asRecord(raw) ?? {};
      const key = parent === null ? name : `${parent}.${name}`;
      const type = property.type ?? property.$ref ?? (property.enum ? `one of ${JSON.stringify(property.enum)}` : "union");
      rows.set(key, { parent, signature: signatureOf(type, property), why: oneLine(property.description ?? property.markdownDescription) });
      visit(property, key);
      visit(property.items, `${key}[]`);
    }
  };
  const root = asRecord(JSON.parse(json));
  visit(root, null);
  for (const [name, node] of Object.entries(asRecord(root?.definitions ?? root?.$defs) ?? {})) {
    rows.set(name, { parent: null, signature: "", why: oneLine(asRecord(node)?.description) });
    visit(node, name);
  }
  return rows;
}

/**
 * What changed between two catalogues, one line each. Rows are matched by name,
 * so a reworded description is silent: cf 1.2.0 to 1.4.0 moved 3,923 lines of
 * flattened text (2026-12-26). A row whose parent is new or gone too is folded
 * into the parent's line.
 */
export function rowChanges(before: Map<string, Row>, after: Map<string, Row>): string[] {
  const only = (these: Map<string, Row>, those: Map<string, Row>, sign: string) =>
    [...these].flatMap(([key, row]) => {
      if (those.has(key) || (row.parent !== null && these.has(row.parent) && !those.has(row.parent))) return [];
      const children = [...these.values()].filter((other) => other.parent === key).length;
      return [
        [`${sign} ${key}`, row.signature, children ? `(${children} setting${children === 1 ? "" : "s"})` : "", row.why && `# ${row.why}`]
          .filter(Boolean)
          .join(" "),
      ];
    });
  // The same move on many settings is one decision upstream made. cf 1.2.0 to
  // 1.4.0 moved 1,567 options, which come out as 490 lines this way.
  const moved = new Map<string, string[]>();
  for (const [key, row] of after) {
    const prior = before.get(key);
    if (!prior || prior.signature === row.signature) continue;
    const leaf = row.parent === null ? key : key.slice(row.parent.length).replace(/^[. ]/, "");
    const change = `${leaf}: ${prior.signature || "(bare)"} -> ${row.signature || "(bare)"}`;
    moved.set(change, [...(moved.get(change) ?? []), key]);
  }
  const changes = [...moved]
    .sort(([, a], [, b]) => b.length - a.length)
    .map(([change, keys]) => (keys.length === 1 ? `~ ${change} (${keys[0]})` : `~ ${change} (${keys.length} places, first ${keys[0]})`));
  return [...only(after, before, "+"), ...only(before, after, "-"), ...changes];
}

// What a consumer can observe. `scripts`, `devDependencies` and publish
// metadata move on every release and change nothing for an installer.
const PUBLIC_FIELDS = ["type", "engines", "bin", "exports", "dependencies", "peerDependencies", "optionalDependencies"];

function manifestText(json: string): string {
  const manifest = asRecord(JSON.parse(json)) ?? {};
  const kept = Object.fromEntries(PUBLIC_FIELDS.filter((field) => field in manifest).map((field) => [field, manifest[field]]));
  // A package pins its own platform binaries at its own version, 19 lines of
  // them in oxc-minify, and every release moves them all.
  const lockstep = JSON.stringify(manifest.version);
  return `${JSON.stringify(kept, null, 2).replaceAll(`: ${lockstep}`, ': "<this version>"')}\n`;
}

/** The `pub` items of a Rust file. A signature that wraps keeps its first line. */
function rustItems(source: string): string {
  const items = source.split("\n").filter((line) => /^\s*pub (?:const |unsafe |async )*(?:fn|struct|enum|trait|type|mod|use|static|\w+:)/.test(line));
  return items.length ? `${items.map((line) => line.trim()).join("\n")}\n` : "";
}

/**
 * The diffable text of one file in a package, or null when the file declares
 * nothing. `path` starts with the archive's own top directory (`package/`,
 * `cc-1.15.0/`), which the caller gets back stripped.
 */
export function surfaceOf(archivePath: string, read: () => string): (Surface & { path: string }) | null {
  const path = archivePath.replace(/^[^/]+\//, "");
  if (/(^|\/)(node_modules|tests?|benches|examples|templates)\//.test(path)) return null;
  if (/^CHANGELOG\.md$/i.test(path)) return { path, kind: "notes", text: read() };
  if (/^dist\/_meta\/(hand-written-)?commands\.json$/.test(path)) return { path, kind: "settings", rows: someRows(commandRows(read()), path) };
  if (path === "config-schema.json") return { path, kind: "settings", rows: someRows(schemaRows(read()), path) };
  if (/^action\.ya?ml$/.test(path) || /^[^/]+\.capnp$/.test(path)) return { path, kind: "api", text: read() };
  if (path === "package.json") return { path, kind: "api", text: manifestText(read()) };
  if (path === "Cargo.toml" || path === "README.md" || /\.d\.[cm]?ts$/.test(path)) return { path, kind: "api", text: read() };
  if (/^src\/.*\.rs$/.test(path)) return { path, kind: "api", text: rustItems(read()) };
  return null;
}

/** Whether `surfaceOf` would read a path, so a caller decodes only those. */
export function isSurface(archivePath: string): boolean {
  let wanted = false;
  try {
    surfaceOf(archivePath, () => {
      wanted = true;
      return "{}";
    });
  } catch {
    // an empty catalogue throws, after it was asked for
  }
  return wanted;
}

/** One row of workerd's compatibility-date.capnp. */
export type Flag = {
  /** the name a Worker lists in compatibilityFlags to turn it on */
  on: string;
  off: string | null;
  /** the compatibility date that turns it on for everyone, or null for opt-in */
  date: string | null;
  experimental: boolean;
  /** upstream's own comment under the field */
  why: string;
};

const annotation = (text: string, name: string) => new RegExp(`\\$${name}\\("([^"]+)"\\)`).exec(text)?.[1] ?? null;

/**
 * Every live flag in the table. A field with no enable name is a retired slot
 * (capnp ordinals are never reused), so it has nothing to report.
 */
export function parseFlags(capnp: string): Flag[] {
  const flags: Flag[] = [];
  for (const [, annotations, comment] of capnp.matchAll(/^ {2}\w+ @\d+ ?: ?Bool([^;]*);((?:\n[ \t]*(?:#.*)?(?=\n|$))*)/gm)) {
    const on = annotation(annotations, "compatEnableFlag");
    if (!on) continue;
    flags.push({
      on,
      off: annotation(annotations, "compatDisableFlag"),
      date: annotation(annotations, "compatEnableDate"),
      experimental: annotations.includes("$experimental"),
      why: comment
        .split("\n")
        .map((line) => line.trim().replace(/^# ?/, ""))
        .join("\n")
        .trim(),
    });
  }
  // A shape this pattern can't read would vanish from the report and look like
  // upstream having nothing to say, so the count is checked against the source.
  const declared = capnp.match(/\$compatEnableFlag\("/g)?.length ?? 0;
  if (flags.length !== declared)
    throw new Error(`read ${flags.length} of ${declared} compatibility flags; parseFlags no longer matches workerd's compatibility-date.capnp`);
  return flags;
}

export type FlagNews = {
  added: Flag[];
  /** the same flag, whose date or experimental gate moved */
  changed: { before: Flag; after: Flag }[];
  /** off at the old compatibility date and on at the new one */
  turnedOn: Flag[];
  /** dated past the compatibility date in use, soonest first */
  onDeck: Flag[];
};

export function flagNews(old: Flag[], next: Flag[], compat: { from: string; to: string }): FlagNews {
  const before = new Map(old.map((flag) => [flag.on, flag]));
  const changed: FlagNews["changed"] = [];
  for (const after of next) {
    const prior = before.get(after.on);
    if (prior && (prior.date !== after.date || prior.experimental !== after.experimental)) changed.push({ before: prior, after });
  }
  const dated = next.filter((flag) => flag.date !== null).sort((a, b) => (a.date ?? "").localeCompare(b.date ?? ""));
  return {
    added: next.filter((flag) => !before.has(flag.on)),
    changed,
    turnedOn: dated.filter((flag) => (flag.date ?? "") > compat.from && (flag.date ?? "") <= compat.to),
    onDeck: dated.filter((flag) => (flag.date ?? "") > compat.to),
  };
}

/** The added and removed lines of a patch that talk about a default. */
export function defaultLines(patch: string): string[] {
  return patch
    .split("\n")
    .filter((line) => /^[+-](?![+-]{2} )/.test(line) && /\bdefaults?\b/i.test(line) && !/\bexport default\b|\bas default\b|"default":/.test(line));
}
