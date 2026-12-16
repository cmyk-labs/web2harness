import { createHash } from "node:crypto";
import { SUMMARY_PREFIX } from "../../../responses/compaction";
import type { CodexParsedRequest } from "../../../types";
import { extractChatGptTurnIdentity } from "../prompt/environment";
import { nativeCallsAvailable } from "../tools/tool-call-policy";
import { CONTEXT_TRANSPORT_VERSION } from "./context-resync";
import { estimateTokens } from "../../../lib/token-estimate";
import { CHATGPT_WEB_PLATFORM_RESERVE_TOKENS } from "../../../models/chatgpt-web-context";

function messageText(item: Record<string, unknown>): string | undefined {
  const content = item.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return undefined;
  return content.flatMap(block => {
    if (!block || typeof block !== "object" || Array.isArray(block)) return [];
    const text = (block as { text?: unknown }).text;
    return typeof text === "string" ? [text] : [];
  }).join("\n");
}

/** Native compaction remains part of the exact identity of a replayed Codex turn. */
function compactionEpoch(input: unknown[] | undefined): unknown {
  return input?.findLast(item => {
    if (!item || typeof item !== "object" || Array.isArray(item)) return false;
    const record = item as Record<string, unknown>;
    return record.type === "compaction"
      || record.type === "compaction_summary"
      || record.type === "context_compaction"
      || (record.role === "user" && messageText(record)?.startsWith(`${SUMMARY_PREFIX}\n`));
  }) ?? null;
}

function conversationScope(
  parsed: CodexParsedRequest,
  namespace: string,
): string | undefined {
  const identity = extractChatGptTurnIdentity(parsed);
  if (!identity.threadId) return undefined;
  const raw = parsed._rawBody as { input?: unknown[] } | undefined;
  return createHash("sha256").update(JSON.stringify({
    transportVersion: CONTEXT_TRANSPORT_VERSION,
    namespace,
    threadId: identity.threadId,
    modelId: parsed.modelId,
    reasoning: parsed.options.reasoning,
    ...(parsed._chatgptModelFamily ? { modelFamily: parsed._chatgptModelFamily } : {}),
    compaction: compactionEpoch(raw?.input),
  })).digest("hex");
}

interface RetainedSource {
  key: string;
  items: number;
  inputHash: string;
  instructionsHash: string;
  toolsHash: string;
  callsAvailable: boolean;
  /** Estimated tokens already in the browser conversation: every sent message and visible answer. */
  conversationTokens: number;
}

/** What a completed browser round sent and received, for the retained conversation size. */
export interface RetainedConversationRound {
  answer?: string;
  /** False when the browser could not reuse the retained page and sent the complete context. */
  reused?: boolean;
  /** Estimated tokens of every sent message and attachment, without the platform reserve. */
  sentTokens?: number;
}

const sourceTokens = (value: unknown, modelId: string): number => estimateTokens(JSON.stringify(value) ?? "", modelId);

// Only completed browser submissions populate this bounded, process-local registry. No source
// text or credentials are retained. A daemon restart therefore rebuilds the complete context.
const retainedSources = new Map<string, RetainedSource>();
const sourceHash = (value: unknown): string => createHash("sha256").update(JSON.stringify(value) ?? "undefined").digest("hex");

/** Invalidate only the rejected page, not another task's or a newer completed source. */
export function forgetRetainedConversationSource(key: string): void {
  for (const [scope, source] of retainedSources) if (source.key === key) retainedSources.delete(scope);
}

function matchesPrefix(parsed: CodexParsedRequest, previous: RetainedSource): boolean {
  const source = parsed.context.source;
  return source !== undefined && Array.isArray(source.input) && source.input.length >= previous.items
    && sourceHash(source.instructions) === previous.instructionsHash
    && sourceHash(source.input.slice(0, previous.items)) === previous.inputHash;
}

/** One compaction epoch keeps one conversation; a new conversation costs the task its momentum. */
export function chatGptConversationKey(
  parsed: CodexParsedRequest,
  namespace: string,
): string | undefined {
  const scope = conversationScope(parsed, namespace);
  if (!scope || !parsed.context.source) return scope;
  const previous = retainedSources.get(scope);
  if (previous && matchesPrefix(parsed, previous)) return previous.key;
  // Removed/revised history or changed instructions must not inherit stale browser context.
  return sourceHash([scope, parsed.context.source, previous?.inputHash ?? null]);
}

/**
 * What the retained conversation of this request holds, for the model's view rather than Codex
 * history: the conversation also keeps visible replies and each round's short protocol reminder.
 */
export function retainedConversationInputTokens(parsed: CodexParsedRequest, namespace: string): number | undefined {
  const scope = conversationScope(parsed, namespace);
  const previous = scope ? retainedSources.get(scope) : undefined;
  return previous ? CHATGPT_WEB_PLATFORM_RESERVE_TOKENS + previous.conversationTokens : undefined;
}

/** Commit the answer for the next round. Return this round’s pre-answer input including the reserve. */
export function rememberRetainedConversationSource(
  parsed: CodexParsedRequest, namespace: string, key: string, round: RetainedConversationRound = {},
): number | undefined {
  const scope = conversationScope(parsed, namespace);
  const source = parsed.context.source;
  if (!scope || !source || !Array.isArray(source.input)) return;
  const previous = retainedSources.get(scope);
  // A continued conversation received only the suffix; a new one received the complete context.
  const continued = round.reused !== false && previous !== undefined && previous.key === key && matchesPrefix(parsed, previous);
  const items = sourceTokens(continued ? source.input.slice(previous.items) : source.input, parsed.modelId);
  const sent = Math.max(items, round.sentTokens ?? 0);
  const input = (continued ? previous.conversationTokens : 0) + sent;
  retainedSources.delete(scope);
  retainedSources.set(scope, {
    key, items: source.input.length, inputHash: sourceHash(source.input), instructionsHash: sourceHash(source.instructions),
    toolsHash: sourceHash(source.tools),
    callsAvailable: nativeCallsAvailable(parsed),
    conversationTokens: input + estimateTokens(round.answer ?? "", parsed.modelId),
  });
  while (retainedSources.size > 128) retainedSources.delete(retainedSources.keys().next().value!);
  return CHATGPT_WEB_PLATFORM_RESERVE_TOKENS + input;
}

/**
 * Full history remains canonical; send a suffix only after proving the completed input prefix.
 * With omitUnchanged, fields the conversation already holds byte-identical stay out of the suffix.
 */
export function retainedConversationResumeRequest(
  parsed: CodexParsedRequest,
  conversationKey?: string,
  options: { omitUnchanged?: boolean } = {},
): CodexParsedRequest | undefined {
  const source = parsed.context.source;
  if (source) {
    const previous = conversationKey ? [...retainedSources.values()].find(entry => entry.key === conversationKey) : undefined;
    if (!previous || !matchesPrefix(parsed, previous) || !Array.isArray(source.input) || source.input.length === previous.items) return parsed;
    const { instructions, tools, ...rest } = source;
    const toolsUnchanged = sourceHash(tools) === previous.toolsHash;
    // A no-call round did not teach the page the native call format. Restore
    // the full contract when tools return, while still appending only new items.
    const omitUnchanged = options.omitUnchanged && (previous.callsAvailable || !nativeCallsAvailable(parsed));
    return {
      ...parsed,
      context: {
        ...parsed.context,
        source: omitUnchanged
          ? { ...rest, input: source.input.slice(previous.items), ...(toolsUnchanged ? {} : { tools }) }
          : { ...source, input: source.input.slice(previous.items) },
        sourceContinuation: {
          prefixItems: previous.items, prefixHash: previous.inputHash,
          ...(omitUnchanged ? { unchanged: toolsUnchanged ? ["instructions", "tools"] as const : ["instructions"] as const } : {}),
        },
      },
    };
  }
  const lastAssistant = parsed.context.messages.findLastIndex(message => message.role === "assistant");
  if (lastAssistant < 0 || lastAssistant === parsed.context.messages.length - 1) return undefined;
  return {
    ...parsed,
    context: {
      ...parsed.context,
      messages: parsed.context.messages.slice(lastAssistant + 1),
    },
  };
}
