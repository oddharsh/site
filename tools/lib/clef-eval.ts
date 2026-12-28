// What the two Clef evals share: which model a run asks, and what it cost.

import { parseArgs } from "node:util";
import type { ClefModel } from "../../src/worker/lib/clef.ts";

const MODELS: readonly ClefModel[] = ["clef", "clef-2", "clef-flash"];

/** `--model <name>`, or the model production asks. */
export function evalModel(argv: string[], production: ClefModel): ClefModel {
  const { values } = parseArgs({ args: argv, options: { model: { type: "string" } }, strict: false });
  if (values.model === undefined) return production;
  const model = MODELS.find((m) => m === values.model);
  if (!model) throw new Error(`--model must be one of ${MODELS.join(", ")}, got ${String(values.model)}`);
  return model;
}

/** Clef and Clef 2 both bill $0.24 and 21,818 neurons per million input tokens,
 *  and nothing for output (Workers AI pricing page, read 2026-12-26). */
export function clefCost(model: ClefModel, inputTokens: number): string {
  if (model !== "clef" && model !== "clef-2") return `${inputTokens} input tokens`;
  return `${inputTokens} input tokens, ${Math.round(inputTokens * 0.021818)} neurons, $${((inputTokens * 0.24) / 1e6).toFixed(4)}`;
}
