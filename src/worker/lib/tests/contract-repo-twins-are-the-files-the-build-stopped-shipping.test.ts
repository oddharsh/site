// ── Repo twins are the files the build stopped shipping ──────────────────────
// A readable twin whose source is a repository file (the homepage, every
// stylesheet and script the build minifies, every page with a file in
// src/pages) is a 302 to that file on GitHub, pinned to the deployed commit.
// lib/repo-twins.ts holds the assets by hand, because the Worker cannot import
// the registry (it reads node:fs); this holds that table to the registry and
// the repository, so a new stylesheet cannot lose its View Source and a renamed
// one cannot redirect to a 404. Build step 7b bakes the page list, and the last
// test reads it back from a built tree.
import { existsSync, readFileSync } from "node:fs";
import { clientSourceFile, minifiedScripts, minifiedStyles } from "../../../../tools/lib/client-assets.ts";
import { ROOT, assert, test } from "../../../../tools/tests/contract-shared.ts";
import { REPO_PAGES, REPO_TWINS, repoTwinRedirect, repoTwinUrl } from "../repo-twins.ts";

const SHA = "0123456789abcdef0123456789abcdef01234567";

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
  assert.equal(repoTwinUrl("/luna.src.css", SHA), `https://github.com/oddharsh/site/blob/${SHA}/src/styles/luna.css`);
  assert.equal(repoTwinUrl("/index.src.html", null), "https://github.com/oddharsh/site/blob/main/src/pages/index.html");
  assert.equal(repoTwinUrl("/lwe/ask.src.js", SHA), `https://github.com/oddharsh/site/blob/${SHA}/src/client/lwe/ask.ts`);
});

test("a page twin links its src/pages file only when the baked list names the page", () => {
  const pages = ["garage/horizon.html", "dotfiles/index.html"];
  assert.equal(repoTwinUrl("/garage/horizon.src.html", SHA, pages), `https://github.com/oddharsh/site/blob/${SHA}/src/pages/garage/horizon.html`);
  assert.equal(repoTwinUrl("/dotfiles/index.src.html", SHA, pages), `https://github.com/oddharsh/site/blob/${SHA}/src/pages/dotfiles/index.html`);
  assert.equal(repoTwinUrl("/writing/in-flux.src.html", SHA, pages), null, "a generated page ships its twin");
  assert.equal(repoTwinUrl("/garage/horizon.src.js", SHA, pages), null, "only a .src.html names a page");
  assert.deepEqual(REPO_PAGES, [], "the committed list is the unbuilt one; step 7b writes the real one");
});

test("the redirect is a 302 with the five-minute public TTL", () => {
  const res = repoTwinRedirect("/luna.src.css");
  assert.equal(res?.status, 302);
  assert.equal(res?.headers.get("location"), "https://github.com/oddharsh/site/blob/main/src/styles/luna.css");
  assert.equal(res?.headers.get("cache-control"), "public, max-age=300, s-maxage=600");
  assert.equal(repoTwinRedirect("/writing/in-flux.src.html"), null);
});

// Anchored at ROOT: a relative path at a module's top level resolves against /
// under workerd (workerd#8786), which would skip this there while bun runs it.
const BUILT = new URL(".build/public/", ROOT);
const needsBuild = !existsSync(BUILT) && "needs a built tree: bun run build";

test("the built tree ships no copy of a repo twin", { skip: needsBuild }, () => {
  const shipped = Object.keys(REPO_TWINS).filter((path) => existsSync(new URL(path.slice(1), BUILT)));
  assert.deepEqual(shipped, []);
});

test("the built Worker names each page with a src/pages file, and only those pages ship no twin", { skip: needsBuild }, () => {
  const staged = readFileSync(new URL(".build/src/worker/lib/repo-twins.ts", ROOT), "utf8");
  const baked = /^export const REPO_PAGES: readonly string\[\] = (.*); \/\/ build:repo-pages$/m.exec(staged)?.[1];
  assert.ok(baked, "step 7b left the build:repo-pages marker unbaked");
  const pages: string[] = JSON.parse(baked);
  assert.ok(pages.length >= 40, `only ${pages.length} pages baked`);
  for (const rel of pages) {
    assert.ok(existsSync(new URL(`src/pages/${rel}`, ROOT)), `${rel} is baked but has no file in src/pages`);
    assert.ok(!existsSync(new URL(rel.replace(/\.html$/, ".src.html"), BUILT)), `${rel} still ships its .src.html`);
  }
  assert.ok(!pages.includes("writing/in-flux.html"));
  assert.ok(existsSync(new URL("writing/in-flux.src.html", BUILT)), "a generated page lost its twin");
  // The class-name and custom-property passes rewrite the staged Worker too, and
  // the route oracle checks a redirect's status alone, so a rewritten path in the
  // table would ship a 302 to a 404. Only the baked line may differ.
  const unbaked = (text: string) => text.replace(/^export const REPO_PAGES: .*$/m, "");
  assert.equal(unbaked(staged), unbaked(readFileSync(new URL("src/worker/lib/repo-twins.ts", ROOT), "utf8")));
});
