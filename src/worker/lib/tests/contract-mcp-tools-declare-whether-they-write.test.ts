// ── every MCP tool says whether it writes ─────────────────────────────────────
// Preview URLs run production bindings, and lib/preview.ts refuses a tool there
// only when the tool says readOnlyHint: false. A decorator default of true made
// silence a claim: a new writer that forgot the flag ran on every preview
// against production data. These pin that silence is now refused.
import { assert, test } from "../../../../tools/tests/contract-shared.ts";
import { mcpTool } from "../mcp-tools.ts";
import { MCP_TOOLS as SITE_TOOLS } from "../../mcp.ts";
import { MCP_TOOLS as SERENDIPITY_TOOLS } from "../../../../serendipity/serendipity.ts";

test("a tool definition that doesn't say whether it writes is refused", () => {
  // Reflect.apply, so the call reaches the runtime check the way an untyped
  // definition would, past the type that already refuses it.
  assert.throws(
    () => Reflect.apply(mcpTool, null, [{ name: "forgot", description: "d" }]),
    /mcp tool forgot: annotations\.readOnlyHint must say whether it writes/,
  );
  assert.throws(() => Reflect.apply(mcpTool, null, [{ name: "vague", annotations: { idempotentHint: false } }]), /mcp tool vague:/);
  assert.equal(mcpTool({ name: "reads", annotations: { readOnlyHint: true } }).annotations.readOnlyHint, true);
  assert.equal(mcpTool({ name: "writes", annotations: { readOnlyHint: false } }).annotations.readOnlyHint, false);
});

test("every tool on both servers states readOnlyHint, and only the vault writers say false", () => {
  const all = [...SITE_TOOLS, ...SERENDIPITY_TOOLS];
  assert.deepEqual(
    all.filter((tool) => typeof tool.annotations.readOnlyHint !== "boolean").map((tool) => tool.name),
    [],
  );
  assert.deepEqual(
    all
      .filter((tool) => tool.annotations.readOnlyHint === false)
      .map((tool) => tool.name)
      .sort((a, b) => a.localeCompare(b)),
    ["representation_capture", "representation_compare"],
  );
  assert.ok(all.length >= 30, `only ${all.length} tools; an import resolved to the wrong list`);
});
