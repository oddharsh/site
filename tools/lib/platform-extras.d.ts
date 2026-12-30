// platform-extras.d.ts — members the tools' program needs that its lib and
// packages do not declare.
//
// `kid` is RFC 7517 §4.5 and every JWK this repo signs with carries one. TS's
// JsonWebKey omits it, which is a gap in the lib rather than in the key.

interface JsonWebKey {
  /** RFC 7517 §4.5 key id. */
  kid?: string;
}

// Playwright ships the PNG codec its screenshot comparisons use as
// `playwright-core/lib/utilsBundle`, listed in its package exports but without
// a declaration file. parity:diff reads screenshots through it rather than add
// a PNG dependency; this names the one call it makes. The exact playwright-core
// pin means a bump that moves the codec fails the import, not a reading.
declare module "playwright-core/lib/utilsBundle" {
  export const PNG: { sync: { read(png: Uint8Array): { width: number; height: number; data: Uint8Array } } };
}
