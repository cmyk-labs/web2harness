import type { AdapterEvent, CodexUsage } from "../types";
import { adapterFailureFromMessage, classifyError, type CodexErrorPayload } from "../lib/errors";
import { usageDisplayTotalTokens } from "../usage/totals";

export function uuid(): string {
  return crypto.randomUUID().replace(/-/g, "");
}

export function responsesUsage(usage: CodexUsage | undefined): Record<string, unknown> {
  if (!usage) return { input_tokens: 0, output_tokens: 0, total_tokens: 0 };
  // inputTokens is already inclusive of cache read/write (types.ts convention).
  const inputTokens = usage.inputTokens;
  const out: Record<string, unknown> = {
    input_tokens: inputTokens,
    output_tokens: usage.outputTokens,
    total_tokens: usageDisplayTotalTokens(usage) ?? inputTokens + usage.outputTokens,
  };
  if (usage.estimated === true) out.estimated = true;
  const inputDetails: Record<string, number> = {};
  if (usage.cachedInputTokens !== undefined) {
    // cached_tokens carries cache READS only, matching OpenAI semantics.
    inputDetails.cached_tokens = usage.cachedInputTokens;
  }
  if (usage.cacheCreationInputTokens !== undefined) {
    inputDetails.cache_write_tokens = usage.cacheCreationInputTokens;
  }
  if (Object.keys(inputDetails).length > 0) {
    out.input_tokens_details = inputDetails;
  }
  if (usage.reasoningOutputTokens !== undefined) {
    out.output_tokens_details = { reasoning_tokens: usage.reasoningOutputTokens };
  }
  return out;
}

export function responseError(status: number, type: string, message: string): CodexErrorPayload {
  return classifyError(status, type, message);
}

// Codex reads only error.code from response.failed and retries every code it does not know, so a
// failure the bridge ruled out for resubmission would run again. These codes keep their own Codex
// handling (compaction, quota, rate-limit back-off, policy, WebSocket recovery) or are cancellations.
const CODEX_HANDLED_ERROR_CODES = new Set([
  "context_length_exceeded", "insufficient_quota", "usage_not_included", "rate_limit_exceeded", "slow_down",
  "server_is_overloaded", "invalid_prompt", "cyber_policy", "bio_policy", "misalignment_policy_violation",
  "previous_response_not_found", "websocket_connection_limit_reached", "client_cancelled", "client_closed_request",
]);

export function adapterFailureFromEvent(event: Extract<AdapterEvent, { type: "error" }>): { httpStatus: number; error: CodexErrorPayload } {
  const failure = classifiedAdapterFailure(event);
  if (event.retryable !== false || (failure.error.code && CODEX_HANDLED_ERROR_CODES.has(failure.error.code))) return failure;
  // invalid_prompt is the Codex code that is never retried and shows the message unchanged.
  return { ...failure, error: { ...failure.error, code: "invalid_prompt", param: failure.error.code } };
}

function classifiedAdapterFailure(event: Extract<AdapterEvent, { type: "error" }>): { httpStatus: number; error: CodexErrorPayload } {
  if (event.status === undefined && event.errorType === undefined && event.code === undefined) {
    return adapterFailureFromMessage(event.message);
  }
  const fallback = adapterFailureFromMessage(event.message);
  const httpStatus = event.status ?? fallback.httpStatus;
  const error = classifyError(httpStatus, event.errorType ?? fallback.error.type, event.message);
  if (event.errorType !== undefined) error.type = event.errorType;
  if (event.code !== undefined) error.code = event.code;
  return { httpStatus, error };
}

export interface OutputItem {
  type: string;
  id: string;
  [key: string]: unknown;
}

const PLAINTEXT_COLLABORATION_CALLS = new Set([
  "spawn_agent",
  "send_message",
  "followup_task",
]);

/**
 * Codex MultiAgent V2 normally treats collaboration message arguments as backend ciphertext.
 * An empty encrypted_function_args list is the protocol's explicit plaintext-delivery marker.
 */
export function plaintextCollaborationFields(namespace: string | undefined, name: string): Record<string, unknown> {
  return namespace === "collaboration" && PLAINTEXT_COLLABORATION_CALLS.has(name)
    ? { encrypted_function_args: [] }
    : {};
}

export function formatErrorResponse(status: number, type: string, message: string): Response {
  return new Response(JSON.stringify({ error: classifyError(status, type, message) }), {
    status, headers: { "Content-Type": "application/json" },
  });
}
