// site-surfaces.ts: the build's one parse of config/site-manifest.json's
// surface list. Five build and probe steps read the same list, and each used
// to cast it to the fields it wanted, so a renamed field read as `undefined`
// and the step filtered on nothing. This checks the fields those steps read
// and names the surface and field that broke.
import { asList, asRecord, asText } from "../../src/worker/lib/parse.ts";

export const SITE_MANIFEST = "config/site-manifest.json";

export type Surface = { path: string; kind: string; section: string; flags: Record<string, boolean> };

export function parseSurfaces(json: unknown, file = SITE_MANIFEST): Surface[] {
  const manifest = asRecord(json);
  if (!manifest || !Array.isArray(manifest.surfaces)) throw new Error(`${file}: must be an object with a surfaces list`);
  return asList(manifest.surfaces).map((item, i) => {
    const where = `${file}: surfaces[${i}]`;
    const surface = asRecord(item) ?? fail(`${where} must be an object, got ${JSON.stringify(item)}`);
    const text = (key: string): string => asText(surface[key]) ?? fail(`${where}.${key} must be a non-empty string, got ${JSON.stringify(surface[key])}`);
    const flagsRaw = asRecord(surface.flags) ?? fail(`${where}.flags must be an object, got ${JSON.stringify(surface.flags)}`);
    const flags: Record<string, boolean> = {};
    for (const [name, value] of Object.entries(flagsRaw)) {
      if (value !== true && value !== false) fail(`${where}.flags.${name} must be true or false, got ${JSON.stringify(value)}`);
      flags[name] = value;
    }
    return { path: text("path"), kind: text("kind"), section: text("section"), flags };
  });
}

function fail(message: string): never {
  throw new Error(message);
}
