// hook-input.ts: the fields this repo's Claude Code hooks read from the JSON
// the harness writes to their stdin. Four hooks read it (conflict-hook,
// format-hook, push-gate, stop-gate); each takes the subset it needs. A field
// that is missing, empty or not a string reads as absent, which is how each
// hook already treats a field the harness left out.
import { asRecord, asText } from "../../src/worker/lib/parse.ts";

export type HookInput = { hook_event_name?: string; session_id?: string; cwd?: string; tool_input?: { command?: string; file_path?: string } };

export function parseHookInput(json: unknown): HookInput {
  const raw = asRecord(json) ?? {};
  const input: HookInput = {};
  const event = asText(raw.hook_event_name);
  if (event !== null) input.hook_event_name = event;
  const session = asText(raw.session_id);
  if (session !== null) input.session_id = session;
  const cwd = asText(raw.cwd);
  if (cwd !== null) input.cwd = cwd;
  const tool = asRecord(raw.tool_input);
  if (tool) {
    input.tool_input = {};
    const command = asText(tool.command);
    if (command !== null) input.tool_input.command = command;
    const file = asText(tool.file_path);
    if (file !== null) input.tool_input.file_path = file;
  }
  return input;
}
