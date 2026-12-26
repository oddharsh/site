// Readable twins whose source is a file in the repository: the build no longer
// ships a copy, and the Worker answers each with a 302 to that file on GitHub.
// The banner on each minified file keeps its /<name>.src.<ext> URL.
//
// Owner calls, 2026-12-08. First the homepage and the stylesheets, which the
// build copied byte for byte. Then the scripts, whose old twin was the type-erased
// output of src/client/<name>.ts: the link shows the TypeScript, which is the
// same program with its types left in. Then every page with a file in src/pages:
// the link shows that file, without the Explorer chrome and first-paint CSS the
// build adds to the served page. A page generated with no repo file behind it
// (/bot, /lens, the /writing documents) still ships its .src.html.
// lib/tests/contract-repo-twins-are-the-files-the-build-stopped-shipping.test.ts
// holds the table to the client asset registry and the page list to src/pages.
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
  "/hoist.src.js": "src/client/hoist.ts",
  "/webmcp.src.js": "src/client/webmcp.ts",
  "/nav-run.src.js": "src/client/nav-run.ts",
  "/nav-tray.src.js": "src/client/nav-tray.ts",
  "/nav-pipes.src.js": "src/client/nav-pipes.ts",
  "/nav-tips.src.js": "src/client/nav-tips.ts",
  "/nav-sound.src.js": "src/client/nav-sound.ts",
  "/lens-kit.src.js": "src/client/lens-kit.ts",
  "/lens-browser.src.js": "src/client/lens-browser.ts",
  "/lens-reader.src.js": "src/client/lens-reader.ts",
  "/lens-wire.src.js": "src/client/lens-wire.ts",
  "/lens-tools.src.js": "src/client/lens-tools.ts",
  "/lens-nlweb.src.js": "src/client/lens-nlweb.ts",
  "/lens-markdown.src.js": "src/client/lens-markdown.ts",
  "/lens-panels.src.js": "src/client/lens-panels.ts",
  "/lens-readiness.src.js": "src/client/lens-readiness.ts",
  "/lens-delta.src.js": "src/client/lens-delta.ts",
  "/lens-vs.src.js": "src/client/lens-vs.ts",
  "/lens-webmcp.src.js": "src/client/lens-webmcp.ts",
  "/lens.src.js": "src/client/lens.ts",
  "/tooltip.src.js": "src/client/tooltip.ts",
  "/infotip.src.js": "src/client/infotip.ts",
  "/garage/md-to-html.src.js": "src/client/garage/md-to-html.ts",
  "/garage/av2-decode.src.js": "src/client/garage/av2-decode.ts",
  "/dotfiles.src.js": "src/client/dotfiles.ts",
  "/nav.src.js": "src/client/nav.ts",
  "/lens-boot.src.js": "src/client/lens-boot.ts",
  "/serendipity.src.js": "src/client/serendipity.ts",
  "/quiz.src.js": "src/client/quiz.ts",
  "/notepad.src.js": "src/client/notepad.ts",
  "/photos-view.src.js": "src/client/photos-view.ts",
  "/whoareyou.src.js": "src/client/whoareyou.ts",
  "/lwe/ask.src.js": "src/client/lwe/ask.ts",
};

// The pages with a file in src/pages, by staged path ("garage/horizon.html").
// Build step 7b writes the list, since it is the step that decides which pages
// ship a twin; an unbuilt tree (bun run dev) leaves it empty.
export const REPO_PAGES: readonly string[] = []; // build:repo-pages

function repoFile(pathname: string, pages: readonly string[]): string | undefined {
  const hand = REPO_TWINS[pathname];
  if (hand !== undefined) return hand;
  const page = /^\/(.+)\.src\.html$/.exec(pathname)?.[1];
  return page !== undefined && pages.includes(`${page}.html`) ? `src/pages/${page}.html` : undefined;
}

export function repoTwinUrl(pathname: string, commit: string | null = BUILD_INFO?.commit ?? null, pages: readonly string[] = REPO_PAGES): string | null {
  const file = repoFile(pathname, pages);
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
