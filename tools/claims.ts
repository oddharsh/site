// claims.ts: list every present-tense claim, where it is marked, and when it
// was last verified. A page shows the same date on hover; this is that hover
// for the claims that live in Markdown and code comments.
//
//   bun run claims            every claim, soonest to expire first
//   bun run claims <text>     only ids or files containing <text>

import { fileURLToPath } from "node:url";
import { scanTree } from "./lib/claims-scan.ts";
import { expiresOn, REGISTRY } from "../src/worker/claims.ts";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const isGeneric = (file: string, context: string) => REGISTRY.generic.some((g) => g.file === file && context.toLowerCase().includes(g.text.toLowerCase()));
const { marks } = scanTree(ROOT, isGeneric);
const filter = process.argv[2] ?? "";

const rows = REGISTRY.claims.map((c) => {
  const at = marks.filter((m) => m.id === c.id).map((m) => `${m.file}:${m.line}`);
  const check = c.check;
  const when = check.kind === "test" ? "every release" : `${check.on}, expires ${expiresOn(check.on)}`;
  const how = check.kind === "test" ? `contract-claims-hold "claim ${c.id}"` : check.how;
  return { id: c.id, at, when, how, sort: check.kind === "test" ? "9999" : expiresOn(check.on) };
});

for (const r of rows.filter((r) => !filter || r.id.includes(filter) || r.at.some((a) => a.includes(filter))).sort((a, b) => a.sort.localeCompare(b.sort))) {
  console.log(`${r.id}\n  verified ${r.when}\n  by ${r.how}\n  at ${r.at.join(", ") || "(unmarked)"}`);
}
