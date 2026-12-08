// Readable twins that are byte-for-byte a file in the repository: the build no
// longer ships a copy, and the Worker answers each with a 302 to that file on
// GitHub. Owner call, 2026-12-08: the static tree carried ten files git already
// serves, and the banner on each minified file keeps its /<name>.src.<ext> URL.
//
// Only a twin the build copies untouched belongs here. A .src.js is type-erased
// TypeScript and a page's .src.html is dressed with Explorer chrome, so a link
// to either repo file would show something other than the program the browser
// runs; those keep shipping. lib/tests/contract-repo-twins-are-the-files-the-
// build-stopped-shipping.test.ts holds this table to the registry's stylesheets.
//
// The link pins the commit BUILD_INFO names, so it shows the source this Worker
// was built from. BUILD_INFO is null outside Workers Builds (bun run dev, and
// deploy:direct), and then the link names main: the nearest true thing, since a
// local tree has no commit to report (build-info.ts says why).
import { BUILD_INFO } from "./build-info.ts";
import { publicCacheControl } from "./http.ts";

const REPO = "https://github.com/oddharsh/site";

export const REPO_TWINS: Readonly<Record<string, string>> = {
  "/index.src.html": "src/pages/index.html",
  "/home-music.src.css": "src/styles/home-music.css",
  "/tooltip.src.css": "src/styles/tooltip.css",
  "/nav-run.src.css": "src/styles/nav-run.css",
  "/nav-tray.src.css": "src/styles/nav-tray.css",
  "/infotip.src.css": "src/styles/infotip.css",
  "/quiz.src.css": "src/styles/quiz.css",
  "/luna.src.css": "src/styles/luna.css",
  "/lwe-base.src.css": "src/styles/lwe-base.css",
  "/prose.src.css": "src/styles/prose.css",
};

export function repoTwinUrl(pathname: string, commit: string | null = BUILD_INFO?.commit ?? null): string | null {
  const file = REPO_TWINS[pathname];
  return file === undefined ? null : `${REPO}/blob/${commit ?? "main"}/${file}`;
}

// A redirect for a repo twin, or null for every other path. The five-minute
// TTL bounds how long a browser follows a link to the previous deploy's commit,
// whose file still exists, so a stale answer is old rather than wrong.
export function repoTwinRedirect(pathname: string): Response | null {
  const location = repoTwinUrl(pathname);
  if (location === null) return null;
  return new Response(null, { status: 302, headers: { location, "cache-control": publicCacheControl(302) } });
}
