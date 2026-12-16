import { createHash } from "node:crypto";
import { decodeCompactionSummary, isReadableCompactionSummaryText, SUMMARY_PREFIX } from "../../../responses/compaction";
import type { CodexParsedRequest } from "../../../types";
import type { ChatGptTurnIdentity, ChatGptTurnUserRevision } from "../prompt/environment";
import { isNativeUserGoalUpdate, readNativeThreadDelegation } from "../../../responses/native-context";

interface CompletedCheckpoint {
  summaryHash: string;
  sourceHashes: ReadonlySet<string>;
  source: ChatGptTurnUserRevision;
  sourceWasSyntheticInstruction: boolean;
}

// Evidence of a checkpoint actually returned by this daemon, not authority inferred from text
// that happens to look like a summary. A new process must not invent a missing handoff.
const checkpoints = new Map<string, CompletedCheckpoint>();
const MAX_CHECKPOINTS = 256;

function scope(parsed: CodexParsedRequest, identity: ChatGptTurnIdentity): string | undefined {
  if (!identity.threadId || !identity.turnId) return undefined;
  return JSON.stringify([identity.threadId, identity.turnId, parsed.modelId, parsed.options.reasoning]);
}

function digest(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function sourceDigest(source: ChatGptTurnUserRevision): string {
  return digest([source.turnId, source.content]);
}

export function rememberCompactionContinuation(
  parsed: CodexParsedRequest,
  identity: ChatGptTurnIdentity,
  sources: readonly ChatGptTurnUserRevision[],
  summary: string,
): void {
  const key = scope(parsed, identity);
  if (!key || !parsed._compactionRequest || !summary || !sources[0]) return;
  // Adapted from miuuyy/codex-chatgpt-web c168286, 4a9035f and 3b47927 (MIT): native compaction
  // drops goals and delegations while retaining older human messages. Keep this checkout's
  // scope and canonical source history.
  const input = (parsed._rawBody as { input?: Array<Record<string, unknown>> } | undefined)?.input;
  const previous = recoverCompactionInstruction(parsed, identity);
  const source = sources[0];
  const sourceItem = Array.isArray(input) ? input.find(item => item && item.id === source.itemId
    && (source.nativeTurnId === undefined || isNativeUserGoalUpdate(item))
    && digest([(item.internal_chat_message_metadata_passthrough as { turn_id?: unknown } | undefined)?.turn_id,
      item.type === "function_call_output" ? item.output : item.content]) === digest([source.nativeTurnId ?? source.turnId, source.content])) : undefined;
  const metadata = sourceItem?.internal_chat_message_metadata_passthrough as {
    turn_id?: unknown; content_item_kinds?: unknown;
  } | undefined;
  const nativeGoal = sourceItem?.type === "message" && sourceItem.role === "user"
    && typeof sourceItem.id === "string" && !!sourceItem.id
    && typeof metadata?.turn_id === "string" && !!metadata.turn_id.trim()
    && Array.isArray(metadata.content_item_kinds) && metadata.content_item_kinds.length === 1
    && (metadata.content_item_kinds[0] === "goal.internal_context" || isNativeUserGoalUpdate(sourceItem));
  const sourceWasSyntheticInstruction = nativeGoal || !!(sourceItem && readNativeThreadDelegation(sourceItem))
    || previous?.sourceWasSyntheticInstruction === true && previous.source.itemId === sources[0].itemId
      && sourceDigest(previous.source) === sourceDigest(sources[0]);
  checkpoints.delete(key);
  checkpoints.set(key, {
    summaryHash: digest(summary), sourceHashes: new Set(sources.map(sourceDigest)),
    source: structuredClone(sources[0]),
    sourceWasSyntheticInstruction,
  });
  while (checkpoints.size > MAX_CHECKPOINTS) checkpoints.delete(checkpoints.keys().next().value!);
}

export function isAcceptedCompactionContinuation(
  parsed: CodexParsedRequest,
  identity: ChatGptTurnIdentity,
  source: ChatGptTurnUserRevision,
): boolean {
  return acceptedCheckpoint(parsed, identity)?.checkpoint.sourceHashes.has(sourceDigest(source)) === true;
}

/** Native compaction may retain only its summary; recover the task solely from our completed handoff. */
export function recoverCompactionInstruction(
  parsed: CodexParsedRequest,
  identity: ChatGptTurnIdentity,
): { source: ChatGptTurnUserRevision; summaryIndex: number; sourceWasSyntheticInstruction: boolean } | undefined {
  const accepted = acceptedCheckpoint(parsed, identity);
  return accepted ? { source: structuredClone(accepted.checkpoint.source), summaryIndex: accepted.summaryIndex,
    sourceWasSyntheticInstruction: accepted.checkpoint.sourceWasSyntheticInstruction } : undefined;
}

/** Upstream beee796101f4 (MIT), #935: history source for pre-turn compaction only.
 * This never authorizes ordinary replay under a new execution turn.
 */
export function previousCompletedCompactionSource(
  parsed: CodexParsedRequest,
  identity: ChatGptTurnIdentity,
): ChatGptTurnUserRevision | undefined {
  const current = scope(parsed, identity);
  if (!parsed._compactionRequest || !current || checkpoints.has(current)) return undefined;
  let source: ChatGptTurnUserRevision | undefined;
  for (const key of [...checkpoints.keys()]) {
    const [threadId, turnId] = JSON.parse(key) as string[];
    if (threadId !== identity.threadId || turnId === identity.turnId
      || key !== scope(parsed, { ...identity, turnId })) continue;
    const previous = acceptedCheckpoint(parsed, { ...identity, turnId });
    if (!previous) continue;
    if (source) return undefined;
    source = previous.checkpoint.source;
  }
  return source ? structuredClone(source) : undefined;
}

function acceptedCheckpoint(
  parsed: CodexParsedRequest,
  identity: ChatGptTurnIdentity,
): { checkpoint: CompletedCheckpoint; summaryIndex: number } | undefined {
  const key = scope(parsed, identity);
  const checkpoint = key ? checkpoints.get(key) : undefined;
  if (!key || !checkpoint) return undefined;
  const input = (parsed._rawBody as { input?: unknown[] } | undefined)?.input;
  if (!Array.isArray(input)) return undefined;
  for (let index = input.length - 1; index >= 0; index -= 1) {
    const item = input[index] as Record<string, unknown> | null;
    if (!item || typeof item !== "object") continue;
    let summary: string | null;
    if (["compaction", "compaction_summary", "context_compaction"].includes(String(item.type))) {
      summary = typeof item.encrypted_content === "string" ? decodeCompactionSummary(item.encrypted_content) : null;
    } else {
      if (item.type !== "message" || item.role !== "user") continue;
      const text = typeof item.content === "string" ? item.content : Array.isArray(item.content)
        ? item.content.map(part => part?.text ?? "").join("\n") : "";
      if (!isReadableCompactionSummaryText(text)) continue;
      summary = text.slice(SUMMARY_PREFIX.length + 1);
    }
    const owner = (item.internal_chat_message_metadata_passthrough as { turn_id?: unknown } | undefined)?.turn_id;
    if (owner !== undefined && owner !== identity.turnId) return undefined;
    return summary !== null && acceptsSummary(key, checkpoint, summary) ? { checkpoint, summaryIndex: index } : undefined;
  }
  return undefined;
}

function acceptsSummary(key: string, checkpoint: CompletedCheckpoint, summary: string): boolean {
  if (digest(summary) !== checkpoint.summaryHash) return false;
  // A long-running continuation does not become invalid merely because time passed. Keep the
  // bounded registry ordered by actual use instead of expiring a still-active native turn.
  checkpoints.delete(key);
  checkpoints.set(key, checkpoint);
  return true;
}
