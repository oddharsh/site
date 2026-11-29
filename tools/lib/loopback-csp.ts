// loopback-csp.ts: let WebKit load a local Worker's assets over plain http.
//
// Every page sends `upgrade-insecure-requests`, and WebKit applies it to
// http://127.0.0.1 where Chrome exempts loopback: each stylesheet and script
// is re-requested over https and fails its TLS handshake. The first WebKit
// sweep of browser:check read 77 unstyled pages as 255 sideways scrolls
// (2026-11-20, gotcha 109), and parity:diff's first WebKit readings
// (2026-11-28) compared unstyled pages too. Only that directive is removed,
// only from documents, and only over http; a deployment is https and is read
// untouched.
import type { BrowserContext } from "playwright-core";

export async function allowLoopbackAssets(ctx: BrowserContext, base: string): Promise<void> {
  if (!base.startsWith("http://")) return;
  await ctx.route(
    () => true,
    async (route) => {
      if (route.request().resourceType() !== "document") return route.fallback();
      const response = await route.fetch();
      const headers = { ...response.headers() };
      const csp = headers["content-security-policy"];
      if (csp) headers["content-security-policy"] = csp.replace(/;?\s*upgrade-insecure-requests/, "");
      await route.fulfill({ response, headers });
    },
  );
}
