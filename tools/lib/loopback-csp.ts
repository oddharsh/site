// loopback-csp.ts — read a local Worker in WebKit with its stylesheets.
//
// Every page sends `upgrade-insecure-requests`. Chrome exempts loopback from
// it; WebKit doesn't, so over http://127.0.0.1 it re-requests each stylesheet
// and script over https, the TLS handshake fails, and the page renders with
// no luna.css. browser:check's first WebKit sweep read 77 unstyled pages as
// 255 sideways scrolls (2026-11-20). parity:diff then read /garage/hidden-flags
// unstyled on both sides (2026-11-28): with `.title-bar` static, its icon's
// `::before { position: absolute; inset: 0 }` filled the first 900px and
// covered every filter button there.
//
// Only that directive is removed, only from documents, and only over http.
// A deployment is https and is read untouched.
import type { BrowserContext } from "playwright-core";

const LOOPBACK_HTTP = /^http:\/\/(localhost|127\.0\.0\.1)[:/]/;

/** Strips `upgrade-insecure-requests` from each loopback http document's CSP in `ctx`. */
export async function allowLoopbackSubresources(ctx: BrowserContext): Promise<void> {
  await ctx.route(LOOPBACK_HTTP, async (route) => {
    if (route.request().resourceType() !== "document") return route.fallback();
    const response = await route.fetch();
    const headers = { ...response.headers() };
    const csp = headers["content-security-policy"];
    if (csp) headers["content-security-policy"] = csp.replace(/;?\s*upgrade-insecure-requests/, "");
    await route.fulfill({ response, headers });
  });
}
