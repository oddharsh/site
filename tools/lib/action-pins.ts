// Every action reference under .github, and whether it names a commit.
//
// A tag is a mutable pointer somebody else owns. `actions/checkout@v7` runs
// whatever that repository last pushed there, so an unpinned reference lets
// them change what CI runs with no diff here.
//
// Bun parses the YAML, so a flow-style step, a value on the next line, a quoted
// key and an alias all arrive as the string GitHub runs. A line scanner did
// this until 2026-12-26, and three of those shapes got past its first version
// (#655). That day both read the same 2,127 references out of all 397 versions
// of these files in the history.
//
// A local `./` reference is followed, never exempted: the file it points at can
// hold a tag too, at any depth and outside .github.
import { existsSync, readFileSync } from "node:fs";
import { join, posix } from "node:path";

/** `owner/repo[/path]@<40 hex>`, or an image by digest, since an image tag
 *  moves the way a git tag does. */
const PINNED = /^(?:[^/@\s:]+\/[^@\s]+@[0-9a-f]{40}|docker:\/\/.+@sha256:[0-9a-f]{64})$/;
export const isPinned = (ref: string): boolean => PINNED.test(ref);

/** Every `uses` value in a workflow or action file, at any depth.
 *  JSON.stringify visits each key once, and throws on a document whose alias
 *  contains itself. */
export function usesIn(source: string): string[] {
  const uses: string[] = [];
  JSON.stringify(Bun.YAML.parse(source), (key, value) => {
    if (key === "uses") uses.push(String(value));
    return value;
  });
  return uses;
}

/** The file a `./` reference names, or null when this checkout holds none.
 *  GitHub resolves it against the repository root, never the referencing file. */
function localTarget(root: string, ref: string): string | null {
  const path = posix.normalize(ref);
  if (path.startsWith("..")) return null;
  // A reusable workflow names its file; an action names the directory.
  const candidates = /\.ya?ml$/.test(path) ? [path] : [posix.join(path, "action.yml"), posix.join(path, "action.yaml")];
  return candidates.find((file) => existsSync(join(root, file))) ?? null;
}

export function auditActionPins(root: string) {
  const files: string[] = [];
  const pinned: string[] = [];
  const problems: string[] = [];
  // GitHub reads workflows at one level; a composite can sit at any depth.
  const globs = [".github/workflows/*.{yml,yaml}", ".github/actions/**/action.{yml,yaml}"];
  // A Set visits what the loop adds to it, so each file a local reference leads
  // to is read once.
  const queue = new Set(globs.flatMap((glob) => [...new Bun.Glob(glob).scanSync({ cwd: root, dot: true })].sort()));
  for (const file of queue) {
    files.push(file);
    for (const ref of usesIn(readFileSync(join(root, file), "utf8"))) {
      if (isPinned(ref)) {
        pinned.push(ref);
      } else if (ref.startsWith("./")) {
        const target = localTarget(root, ref);
        if (target) queue.add(target);
        else problems.push(`${file} uses ${ref}, and no action file sits there in this checkout`);
      } else {
        problems.push(`${file} uses ${ref}, which names no 40-character commit; pin the commit and keep the version as a comment`);
      }
    }
  }
  return { files, pinned, problems };
}
