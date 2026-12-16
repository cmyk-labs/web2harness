import type { CompletionFenceCommit, CompletionFenceState, CompletionFenceWait } from "../tools/completion-fence";
import type { ChatGptOutputContinuation } from "./output-continuation";
import { observeMcpCompletion, type ChatGptMcpCallObservation } from "./mcp-call-observation";
import { CHATGPT_EMPTY_RESPONSE_GRACE_MS } from "./turn-observation";

export type ReplyRevision = Extract<CompletionFenceState, { revision: number }>;

interface ReplyCommit {
  revision: CompletionFenceState;
  observation: ReturnType<ChatGptMcpCallObservation["snapshot"]>;
  wait: CompletionFenceWait;
  commit(revision: number, text: string, reservation?: string): Promise<CompletionFenceCommit>;
}

/** Only a source that already proved identity and completeness may offer a reply.
 * The DOM captures its broker revision before the final fresh read. A stream
 * obtains it at completion. Neither can publish after a late claim. */
export async function decideBrowserReply(
  markdown: string,
  options: {
    visibleText?: string;
    continuation?: { state: ChatGptOutputContinuation; reservationId?: string };
    allowTools: boolean;
    needsConfirmation(text: string): boolean;
    fence?: ReplyCommit;
    signal?: AbortSignal;
  },
): Promise<{ action: "wait" } | { action: "confirm" | "deliver"; text: string }> {
  const { continuation, fence, signal } = options;
  signal?.throwIfAborted();
  const text = continuation ? continuation.state.complete(markdown, options.allowTools) : markdown;
  if (text.trim() === "api_tool unavailable" || options.visibleText === "api_tool unavailable") {
    throw new Error("ChatGPT selected mode rejected the Codex Native MCP tool (api_tool unavailable)");
  }
  if (options.needsConfirmation(text)) return { action: "confirm", text };
  if (fence) {
    if (continuation && fence.observation.boundCalls > 0) {
      throw new Error("A prose continuation attempted a new MCP tool call");
    }
    const state = observeMcpCompletion(fence.revision, fence.observation, fence.wait, Date.now(), CHATGPT_EMPTY_RESPONSE_GRACE_MS);
    if (!("revision" in state)) return { action: "wait" };
    const receipt = await fence.commit(state.revision, text, continuation?.reservationId);
    if (receipt.state !== "committed") return { action: "wait" };
  }
  return { action: "deliver", text };
}
