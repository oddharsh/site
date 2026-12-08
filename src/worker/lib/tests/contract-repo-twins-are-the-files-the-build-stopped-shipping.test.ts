// ── Repo twins are the files the build stopped shipping ──────────────────────
// A readable twin whose source is a repository file (the homepage, every
// stylesheet step 4 minifies, every script step 3 minifies) is a 302 to that
// file on GitHub, pinned to the deployed commit. lib/repo-twins.ts holds the table by hand, because the
// Worker cannot import the registry (it reads node:fs); this holds the table to
// the registry, and to the repository, so a new stylesheet cannot lose its
// View Source and a renamed one cannot redirect to a 404. Only a page's
// .src.html still ships.
import { existsSync } from "node:fs";
import { clientSourceFile, minifiedScripts, minifiedStyles } from "../../../../tools/lib/client-assets.ts";
import { ROOT, assert, test } from "../../../../tools/tests/contract-shared.ts";
import { REPO_TWINS, repoTwinRedirect, repoTwinUrl } from "../repo-twins.ts";

test("the table is the homepage plus every stylesheet and script the build minifies, each a file in the repository", () => {
  const want = {
    "/index.src.html": "src/pages/index.html",
    ...Object.fromEntries(minifiedStyles().map((f) => [`/${f.replace(/\.css$/, ".src.css")}`, `src/styles/${f}`])),
    ...Object.fromEntries(minifiedScripts().map((r) => [r.twin, clientSourceFile(r.file)])),
  };
  assert.deepEqual(REPO_TWINS, want);
  for (const file of Object.values(REPO_TWINS)) assert.ok(existsSync(new URL(file, ROOT)), `${file} is not in the repository`);
});

test("a repo twin links the commit the Worker was built from, or main when no builder named one", () => {
  const sha = "0123456789abcdef0123456789abcdef01234567";
  assert.equal(repoTwinUrl("/luna.src.css", sha), `https://github.com/oddharsh/site/blob/${sha}/src/styles/luna.css`);
  assert.equal(repoTwinUrl("/index.src.html", null), "https://github.com/oddharsh/site/blob/main/src/pages/index.html");
  assert.equal(repoTwinUrl("/lwe/ask.src.js", sha), `https://github.com/oddharsh/site/blob/${sha}/src/client/lwe/ask.ts`);
  assert.equal(repoTwinUrl("/garage/horizon.src.html", sha), null, "a dressed page twin still ships");
});

test("the redirect is a 302 with the five-minute public TTL", () => {
  const res = repoTwinRedirect("/luna.src.css");
  assert.equal(res?.status, 302);
  assert.equal(res?.headers.get("location"), "https://github.com/oddharsh/site/blob/main/src/styles/luna.css");
  assert.equal(res?.headers.get("cache-control"), "public, max-age=300, s-maxage=600");
  assert.equal(repoTwinRedirect("/garage/horizon.src.html"), null);
});

// Anchored at ROOT: a relative path at a module's top level resolves against /
// under workerd (workerd#8786), which would skip this there while bun runs it.
const BUILT = new URL(".build/public/", ROOT);

test("the built tree ships no copy of a repo twin", { skip: !existsSync(BUILT) && "needs a built tree: bun run build" }, () => {
  const shipped = Object.keys(REPO_TWINS).filter((path) => existsSync(new URL(path.slice(1), BUILT)));
  assert.deepEqual(shipped, []);
});
