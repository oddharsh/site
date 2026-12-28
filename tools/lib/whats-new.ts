// whats-new.ts: which pins moved between two commits, what upstream said about
// each, and the report that puts both beside what the package ships.
//
// Five jobs move this repo's versions (deps-pin, Dependabot,
// bun-pin, compat-pin, and people), and each writes its own PR body. This reads
// the commits instead of the job, so one report covers all of them.
//
// Pure, and free of Bun globals, because the contract suite also runs on node.
// tools/whats-new.ts does the fetching.

import { asList, asRecord, asText } from "../../src/worker/lib/parse.ts";
import { COMPAT_CONFIGS, readCompatDate } from "./compat-date.ts";
import { compareSemver, parseSemver } from "./deps-plan.ts";
import { EXACT_PIN } from "./dependency-docs.ts";
import { parse as parseToml } from "./toml.ts";
import type { Flag } from "./upstream-surface.ts";

export type Kind = "npm" | "preview" | "git" | "crate" | "action" | "bun" | "compat";
export type Pin = {
  kind: Kind;
  /** package, crate, or owner/repo for an action */
  name: string;
  version: string;
  /** what a person calls the version when `version` is a commit */
  label?: string;
};
export type Move = { kind: Kind; name: string; from: Pin; to: Pin };

/** Whether `parsePins` can read a tracked path. */
export const isPinFile = (path: string): boolean =>
  /(^|\/)package\.json$/.test(path) ||
  /(^|\/)Cargo\.lock$/.test(path) ||
  /^\.github\/.*\.ya?ml$/.test(path) ||
  path === "config/bun-pin.json" ||
  COMPAT_CONFIGS.some((config) => config.path === path);

function npmPin(name: string, spec: string): Pin[] {
  const preview = /^https:\/\/pkg\.pr\.new\/([^/]+\/[^/]+)\/.+@([0-9a-f]{7,40})$/.exec(spec);
  if (preview) return [{ kind: "preview", name, version: preview[2] }];
  const git = /^github:([\w.-]+\/[\w.-]+)#([0-9a-f]{40})$/.exec(spec);
  if (git) return [{ kind: "git", name: git[1], version: git[2], label: git[2].slice(0, 9) }];
  return EXACT_PIN.test(spec) ? [{ kind: "npm", name, version: spec }] : [];
}

/**
 * The crates this repo names itself. Cargo.lock lists them under the one
 * package with no `source`, and the lock is what moves when Dependabot bumps
 * a caret range (cc 1.14.0 to 1.15.0 never touched Cargo.toml).
 */
function cratePins(lock: string): Pin[] {
  const packages = asList(parseToml(lock).package).flatMap((entry) => {
    const declared = asRecord(entry);
    return declared ? [declared] : [];
  });
  const wanted = new Set(packages.filter((p) => p.source === undefined).flatMap((p) => asList(p.dependencies)));
  return packages.flatMap((p): Pin[] => {
    const name = asText(p.name);
    const version = asText(p.version);
    const source = asText(p.source);
    // An ambiguous name is listed as "name version".
    if (!name || !version || !source || !(wanted.has(name) || wanted.has(`${name} ${version}`))) return [];
    const git = /^git\+https:\/\/github\.com\/([\w.-]+\/[\w.-]+?)(?:\.git)?\?.*#([0-9a-f]{40})$/.exec(source);
    return git ? [{ kind: "git", name: git[1], version: git[2], label: git[2].slice(0, 9) }] : [{ kind: "crate", name, version }];
  });
}

/** Every pin one file declares. A path `isPinFile` rejects declares none. */
export function parsePins(path: string, text: string | null): Pin[] {
  if (text === null) return [];
  const compat = COMPAT_CONFIGS.find((config) => config.path === path);
  if (compat) return [{ kind: "compat", name: "compatibility date", version: readCompatDate(text, compat.format, path) }];
  if (path === "config/bun-pin.json") {
    const version = asText(asRecord(JSON.parse(text))?.bun);
    return version && parseSemver(version) ? [{ kind: "bun", name: "bun", version }] : [];
  }
  if (path.endsWith("Cargo.lock")) return cratePins(text);
  if (path.endsWith("package.json")) {
    const manifest = asRecord(JSON.parse(text)) ?? {};
    return ["dependencies", "devDependencies", "optionalDependencies", "catalog"].flatMap((field) =>
      Object.entries(asRecord(manifest[field]) ?? {}).flatMap(([name, spec]) => npmPin(name, asText(spec, ""))),
    );
  }
  return [...text.matchAll(/\buses:\s*["']?([\w.-]+\/[\w.-]+)(?:\/[^@\s"']+)?@([0-9a-f]{40})["']?(?:\s*#\s*(v?\d\S*))?/g)].map(([, name, version, label]) => ({
    kind: "action",
    name,
    version,
    label: label ?? version.slice(0, 9),
  }));
}

/** Every pin whose version differs between two trees. An added or a removed
 *  dependency is a decision its own PR explains, so neither is a move. */
export function pinMoves(before: Pin[], after: Pin[]): Move[] {
  const group = (pins: Pin[]) => {
    const out = new Map<string, Map<string, Pin>>();
    for (const pin of pins) {
      const key = `${pin.kind} ${pin.name}`;
      out.set(key, (out.get(key) ?? new Map<string, Pin>()).set(pin.version, pin));
    }
    return out;
  };
  const old = group(before);
  return [...group(after)].flatMap(([key, versions]) => {
    const prior = old.get(key) ?? new Map<string, Pin>();
    const from = [...prior.values()].find((pin) => !versions.has(pin.version));
    const to = [...versions.values()].findLast((pin) => !prior.has(pin.version));
    return from && to ? [{ kind: to.kind, name: to.name, from, to }] : [];
  });
}

export const versionLabel = (pin: Pin) => pin.label ?? pin.version;

// Tag shapes the package name doesn't predict.
const TAG_PREFIX: Record<string, string> = { "oxc-minify": "crates_v" };

/** The version a release tag names for this package, or null for a neighbour's
 *  tag. A monorepo publishes several packages from one release list. */
export function taggedVersion(tag: string, name: string): string | null {
  const m = /^(.*?)v?(\d+\.\d+\.\d+(?:[-+][\w.-]+)?)$/.exec(tag);
  if (!m) return null;
  const [, prefix, version] = m;
  const bare = name.replace(/^@[^/]+\//, "").replace(/^[^/]+\//, "");
  const known = ["", ...[name, bare].flatMap((n) => [`${n}@`, `${n}-`, `${n}_`, `${n}/`])];
  if (known.includes(prefix) || tag === `${TAG_PREFIX[name]}${version}`) return version;
  return null;
}

export type Release = { tag: string; body: string; url: string };

/** The releases a bump crosses, oldest first: after `from`, up to `to`. */
export function releasesBetween(releases: Release[], name: string, from: string, to: string): Release[] {
  const start = taggedVersion(from, name) ?? from;
  const end = taggedVersion(to, name) ?? to;
  if (!parseSemver(start) || !parseSemver(end)) return [];
  return releases
    .flatMap((release) => {
      const version = taggedVersion(release.tag, name);
      return version && parseSemver(version) && compareSemver(version, start) > 0 && compareSemver(version, end) <= 0 ? [{ release, version }] : [];
    })
    .sort((a, b) => compareSemver(a.version, b.version))
    .map(({ release }) => release);
}

/** An extended regular expression for `git grep` that finds this repo's uses. */
export function usePattern({ kind, name }: Move): string | null {
  const literal = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  if (kind === "npm" || kind === "preview") return `(from|import|require|resolve)[ (]*["']${literal}(/[^"']*)?["']|node_modules/${literal}/`;
  // Spelled out because git grep on macOS has no \\b.
  if (kind === "crate") return `(^|[^[:alnum:]_])${name.replaceAll("-", "_")}::`;
  if (kind === "action") return `uses: *${literal}[@/]`;
  return null;
}

/** One line per flag: how to set it, when it stops being a choice, and why. */
export function flagText(flags: Flag[]): string {
  return flags
    .map((flag) => {
      const when = flag.date ? `on by default from ${flag.date}` : flag.experimental ? "experimental, opt-in" : "opt-in, no date";
      return [`${flag.on}  (${when}${flag.off ? `; opt out with ${flag.off}` : ""})`, ...flag.why.split("\n").map((line) => `    ${line}`.trimEnd())].join(
        "\n",
      );
    })
    .join("\n\n");
}

export type Block = { title: string; lang: "diff" | "text" | "markdown"; text: string };
export type Entry = {
  move: Move;
  repo: string | null;
  /** sentences this tool wrote; upstream's words go in blocks */
  facts: string[];
  blocks: Block[];
};

/** Upstream text goes in a fence longer than any run of backticks inside it,
 *  so a release note can't mention people, link issues or add markup here. */
export function fence(text: string, lang: string): string {
  const longest = Math.max(2, ...[...text.matchAll(/`+/g)].map((m) => m[0].length));
  const ticks = "`".repeat(longest + 1);
  return `${ticks}${lang}\n${text.trimEnd()}\n${ticks}`;
}

const LINE_CHARS_MAX = 400;

function clip(text: string, linesMax: number): string {
  const lines = text
    .trimEnd()
    .split("\n")
    .map((line) => (line.length > LINE_CHARS_MAX ? `${line.slice(0, LINE_CHARS_MAX)}...` : line));
  if (lines.length <= linesMax) return lines.join("\n");
  return [...lines.slice(0, linesMax), `... ${lines.length - linesMax} more lines in the full report`].join("\n");
}

function entryText({ move, repo, facts, blocks }: Entry, linesMax: number): string {
  const title = repo ? `[${move.name}](https://github.com/${repo})` : move.name;
  const details = blocks.map(
    ({ title: summary, lang, text }) => `<details><summary>${summary}</summary>\n\n${fence(clip(text, linesMax), lang)}\n\n</details>`,
  );
  return [`### ${title} ${versionLabel(move.from)} -> ${versionLabel(move.to)}`, facts.map((fact) => `- ${fact}`).join("\n"), ...details]
    .filter(Boolean)
    .join("\n\n");
}

/** Two packages from one repository carry the same commits and changesets.
 *  Each keeps its own diffs, and points at the first for the rest. */
export function foldRepeats(entries: Entry[]): Entry[] {
  const seen = new Map<string, string>();
  return entries.map((entry) => {
    const repeats = entry.blocks.filter((block) => seen.has(block.text));
    const from = repeats.length ? seen.get(repeats[0].text) : undefined;
    for (const block of entry.blocks) if (!seen.has(block.text)) seen.set(block.text, entry.move.name);
    if (!from) return entry;
    return {
      ...entry,
      facts: [...entry.facts, `Same as ${from} above: ${repeats.map((block) => block.title.replace(/:.*/, "").toLowerCase()).join(", ")}.`],
      blocks: entry.blocks.filter((block) => !repeats.includes(block)),
    };
  });
}

/** "1 release", "4 releases" */
export const count = (n: number, noun: string) => `${n.toLocaleString("en-US")} ${noun}${n === 1 ? "" : "s"}`;

export const MARKER = "<!-- whats-new -->";

/** The whole report. With `charsMax`, blocks shrink together until it fits. */
export function render(entries: Entry[], { command, charsMax = Infinity }: { command: string; charsMax?: number }): string {
  const head = [
    MARKER,
    "## What's new in these bumps",
    entries.length
      ? "Release notes are what upstream chose to mention; the diffs are what the package ships. The `whats-new` skill turns this into an entry in `docs/WHATS-NEW.md`."
      : "No pinned version moved.",
    `Full report: \`${command}\``,
  ].join("\n\n");
  const at = (linesMax: number) => `${[head, ...entries.map((entry) => entryText(entry, linesMax))].join("\n\n")}\n`;
  for (const linesMax of [Infinity, 400, 200, 100, 60, 30, 15, 5]) {
    const report = at(linesMax);
    if (report.length <= charsMax) return report;
  }
  const bare = `${[head, ...entries.map((entry) => entryText({ ...entry, blocks: [] }, 0))].join("\n\n")}\n`;
  if (bare.length > charsMax)
    throw new Error(`${entries.length} bumps need ${bare.length} characters with every diff dropped, past the limit of ${charsMax}; run it over fewer commits`);
  return bare;
}
