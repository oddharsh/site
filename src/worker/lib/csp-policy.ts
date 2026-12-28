// lib/csp-policy.ts — the Content-Security-Policy strings, and nothing else.
//
// A LEAF module on purpose. lib/security.ts applies these to every response, and
// lib/chrome.ts (lunaPage) now composes a hashed policy for the page it renders
// (lib/inline-csp.ts). chrome.ts cannot import security.ts: security.ts imports
// speculation.ts, which imports ledger.ts, which imports chrome.ts. So the
// strings live here, imported by both, with no imports of their own.

const CSP_SCRIPT_SRC_LOOSE = "'self' 'unsafe-inline'";

// The hashed policy is ENFORCED, and there is no report-only twin. The
// ENFORCE_PAGE_HASHES rollout flag was pinned TRUE from 2026-08-16 and deleted
// 2026-08-23, so rolling back is `git revert` rather than a flag. Gotcha 17
// holds the rule and its checks.

// Everything after script-src, held once so the loose and hashed policies cannot
// drift apart. img-src is 'self' data: per #186 — do NOT let a rebase quietly
// restore the two spotifycdn hosts that landed here before it.
//
// `upgrade-insecure-requests` is a NAVIGATION directive, so a browser ignores it
// in a report-only policy (Chrome logged a security issue on every page load for
// it, 2026-08-07, #249). Keep the general rule if a report-only policy ever
// returns: a directive the spec ignores in report-only (`sandbox` is the other)
// belongs in the enforcing policy alone, never behind a suppression.
const CSP_TAIL =
  "style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; font-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'; object-src 'none'; worker-src 'self'; manifest-src 'self'; upgrade-insecure-requests";

const cspWith = (scriptSrc: string) => `default-src 'self'; script-src ${scriptSrc}; ${CSP_TAIL}`;

export const CSP_LOOSE = cspWith(CSP_SCRIPT_SRC_LOOSE);

// 'self' stays alongside the hashes: it covers the EXTERNAL scripts (/a/nav.js,
// /tooltip.js, /hoist.js) and the dynamic import()s the homepage
// makes. Deliberately no 'strict-dynamic', which would make 'self' inert for
// scripts and break exactly those loads.
// An EMPTY hash list is meaningful and is the best case: a document with no inline
// script at all gets a bare `script-src 'self'`, which is the strictest this policy
// can be. Do not confuse it with "no entry", which means the build could not speak
// for this document and falls back to the loose policy.
// /whoareyou's browser reads the visitor's RDAP record itself, because the Worker
// can't: ARIN, RIPE and LACNIC refuse the post-quantum-only TLS 1.3 handshake
// Cloudflare requires of Worker subrequests from 2027-02-02 (probed 2026-12-18).
// rdap.arin.net is the bootstrap (src/client/whoareyou.ts asks it first). It
// answers for its own blocks and 303s to the registry that holds any other, and
// CSP checks every hop, so all 5 are listed.
// A connect-src origin widens only the page that needs it, never CSP_TAIL.
const CONNECT_SRC_EXTRA: Readonly<Record<string, readonly string[]>> = {
  "/whoareyou": ["https://rdap.arin.net", "https://rdap.db.ripe.net", "https://rdap.apnic.net", "https://rdap.lacnic.net", "https://rdap.afrinic.net"],
};

/** `csp` with the extra connect-src origins `pathname` needs, or `csp` itself, including when it already has them. */
export function withConnectSrcFor(pathname: string, csp: string): string {
  const extra = CONNECT_SRC_EXTRA[pathname];
  if (extra === undefined) return csp;
  const connectSrc = `connect-src 'self' ${extra.join(" ")};`;
  // withSecurityHeaders keeps a policy that differs from CSP_LOOSE, and a widened
  // one does, so a response wrapped twice arrives here already widened.
  if (csp.includes(connectSrc)) return csp;
  const widened = csp.replace("connect-src 'self';", connectSrc);
  if (widened === csp) throw new Error(`no "connect-src 'self';" to widen in the CSP for ${pathname}: ${csp}`);
  return widened;
}

export const cspHashed = (hashes: readonly string[]) => cspWith(["'self'", ...hashes.map((h) => `'sha256-${h}'`)].join(" "));
