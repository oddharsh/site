// The Worker runs with Node compatibility, but gen-runtime-types excludes
// Node globals. Declare just the synchronous hash operation used for CSP.
declare module "node:crypto" {
  export function hash(algorithm: "sha256", data: string, outputEncoding: "base64"): string;
}
