import { createHash } from "node:crypto";
import { SUMMARY_PREFIX } from "../../../responses/compaction";
import type { CodexParsedRequest } from "../../../types";
import { extractChatGptTurnIdentity } from "../prompt/environment";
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
  /** Estimated tokens already in the browser conversation: every sent message and visible answer. */
  conversationTokens: number;
  /** What the last round sent besides Codex input items: instructions, tools and bridge protocol. */
  roundOverheadTokens: number;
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

/**
 * With maxConversationTokens, a retained conversation whose next appended round would exceed that
 * budget is not continued: the request starts a new conversation with the complete context. The
 * conversation holds more than the Codex context: each round repeats instructions, tools and
 * protocol, and visible answers stay in it. Appending could otherwise push earlier content out of
 * view before Codex compacts.
 */
export function chatGptConversationKey(
  parsed: CodexParsedRequest,
  namespace: string,
  options: { maxConversationTokens?: number } = {},
): string | undefined {
  const scope = conversationScope(parsed, namespace);
  if (!scope || !parsed.context.source) return scope;
  const previous = retainedSources.get(scope);
  if (previous && matchesPrefix(parsed, previous)) {
    if (options.maxConversationTokens === undefined) return previous.key;
    const appended = (parsed.context.source.input as unknown[]).slice(previous.items);
    // An appended round repeats the instructions, tools and protocol of the previous round.
    const projected = CHATGPT_WEB_PLATFORM_RESERVE_TOKENS + previous.conversationTokens
      + sourceTokens(appended, parsed.modelId) + previous.roundOverheadTokens;
    if (projected <= options.maxConversationTokens) return previous.key;
    // Deterministic, so a reconnect of the same request rejoins the same new conversation.
    return sourceHash([scope, parsed.context.source, previous.inputHash, "conversation-budget"]);
  }
  // Removed/revised history or changed instructions must not inherit stale browser context.
  return sourceHash([scope, parsed.context.source, previous?.inputHash ?? null]);
}

/** Call only after the owned browser submission has completed with a usable response. */
export function rememberRetainedConversationSource(
  parsed: CodexParsedRequest, namespace: string, key: string, round: RetainedConversationRound = {},
): void {
  const scope = conversationScope(parsed, namespace);
  const source = parsed.context.source;
  if (!scope || !source || !Array.isArray(source.input)) return;
  const previous = retainedSources.get(scope);
  // A continued conversation received only the suffix; a new one received the complete context.
  const continued = round.reused !== false && previous !== undefined && previous.key === key && matchesPrefix(parsed, previous);
  const items = sourceTokens(continued ? source.input.slice(previous.items) : source.input, parsed.modelId);
  const sent = Math.max(items, round.sentTokens ?? 0);
  retainedSources.delete(scope);
  retainedSources.set(scope, {
    key, items: source.input.length, inputHash: sourceHash(source.input), instructionsHash: sourceHash(source.instructions),
    conversationTokens: (continued ? previous.conversationTokens : 0) + sent + estimateTokens(round.answer ?? "", parsed.modelId),
    roundOverheadTokens: sent - items,
  });
  while (retainedSources.size > 128) retainedSources.delete(retainedSources.keys().next().value!);
}

/** Full history remains canonical; send a suffix only after proving the completed input prefix. */
export function retainedConversationResumeRequest(
  parsed: CodexParsedRequest,
  conversationKey?: string,
): CodexParsedRequest | undefined {
  const source = parsed.context.source;
  if (source) {
    const previous = conversationKey ? [...retainedSources.values()].find(entry => entry.key === conversationKey) : undefined;
    if (!previous || !matchesPrefix(parsed, previous) || !Array.isArray(source.input) || source.input.length === previous.items) return parsed;
    return {
      ...parsed,
      context: {
        ...parsed.context,
        source: { ...source, input: source.input.slice(previous.items) },
        sourceContinuation: { prefixItems: previous.items, prefixHash: previous.inputHash },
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
