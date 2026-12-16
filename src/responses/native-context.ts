/** Native goal edits use a history ID, not the active task ID. Text alone is not attribution.
 * Adapted from miuuyy/codex-chatgpt-web c3b24da038d7 (MIT), issue #957.
 */
export function isNativeUserGoalUpdate(item: Record<string, unknown>): boolean {
  if (item.type !== "message" || item.role !== "user" || typeof item.id !== "string" || !item.id) return false;
  const metadata = item.internal_chat_message_metadata_passthrough as {
    turn_id?: unknown; content_item_kinds?: unknown;
  } | undefined;
  const kinds = metadata?.content_item_kinds;
  if (typeof metadata?.turn_id !== "string" || !/^auto-compact-\d+$/.test(metadata.turn_id)
    || !Array.isArray(kinds) || kinds.length !== 1
    || (kinds[0] !== "user.goal" && kinds[0] !== "user.goal.omitted")) return false;
  if (!Array.isArray(item.content) || item.content.length !== 1) return false;
  const part = item.content[0];
  return part?.type === "input_text" && typeof part.text === "string";
}

/** Native desktop cross-thread input has no matching model tool call. */
export function readNativeThreadDelegation(item: Record<string, unknown>): { sourceThreadId: string; output: string } | undefined {
  const metadata = item.internal_chat_message_metadata_passthrough as { turn_id?: unknown } | undefined;
  if (item.type !== "function_call_output" || item.name !== "send_message_to_thread"
    || item.namespace !== "codex_app" || item.call_id !== undefined
    || typeof item.id !== "string" || !item.id
    || typeof metadata?.turn_id !== "string" || !metadata.turn_id.trim()
    || typeof item.output !== "string") return;
  const fields = /^<codex_delegation>\s*<source_thread_id>([^<>]+)<\/source_thread_id>\s*<input>([^<>]+)<\/input>\s*<\/codex_delegation>$/.exec(item.output.trim());
  if (!fields || !fields.slice(1).every(text => text.trim() && !/&(?!amp;|lt;|gt;)/.test(text))) return;
  // Decode the producer's escapes exactly once for attribution; task contents stay original.
  const decode = (text: string) => text.replace(/&(amp|lt|gt);/g, (_, name: string) => ({ amp: "&", lt: "<", gt: ">" })[name]!);
  return { sourceThreadId: decode(fields[1]!), output: item.output };
}
