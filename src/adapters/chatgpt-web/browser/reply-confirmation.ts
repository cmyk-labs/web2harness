import { splitNativeToolCallBlocks } from "../tools/native-tool-call-block";

/** A bounded repair for missing public output or confusion between page tools and Codex
 * tools, not task-quality certification. Ordinary text answers require no extra model turn.
 * A confirmation token only acknowledges a prior answer; it proves no workspace result.
 */
export type ReplyConfirmationKind = "no_final" | "no_tool_call" | "no_summary";

export const CODEX_TASK_COMPLETE = "CODEX_TASK_COMPLETE";

const PAGE_TOOLS = "this ChatGPT page's own tools, which cannot reach the Codex workspace and whose results never reach Codex";

export function replyConfirmationPrompt(kind: ReplyConfirmationKind): string {
  if (kind === "no_summary") return "Your previous reply ended without a public answer. Return the complete requested checkpoint summary now as ordinary reply text, without calling any tool.";
  return kind === "no_final"
    ? `Your previous reply ended without a public answer. Any tool calls in it went to ${PAGE_TOOLS}, and no Codex tool ran for it. Continue the same task now: return one complete codex_tool_calls block, or, if the whole task is finished, the complete final answer. A failed call to this page's tools says nothing about Codex tools. A completion acknowledgement alone is not an answer. Preserve existing Codex tool results; do not rerun completed calls.`
    : `Your previous reply had no codex_tool_calls block, so Codex ran nothing for it. Any tool calls in it went to ${PAGE_TOOLS}; their failure says nothing about Codex tools, which stay available here by writing a block. If the requested work is not fully done, return one complete codex_tool_calls block now. A plan, a status update or a list of unfinished work does not finish the task. Only if the whole task is finished and your previous reply is its complete final answer, reply with exactly ${CODEX_TASK_COMPLETE}. This confirmation request applies only to your immediate next reply. After subsequent Codex tool results, return the actual requested answer or next tool-call block, not this acknowledgement.`;
}

/** A bare marker from a previous exchange is not a new answer to confirm.
 * Never strip a suffix or Markdown from the original response. */
export function isStaleAcknowledgement(reply: string): boolean {
  return reply.trim() === CODEX_TASK_COMPLETE;
}

// Only the immediate corrective reply can carry a control footer. Code samples
// and backtick-quoted text remain literal, including fenced examples.
const COMPLETION_LINE = /(?:^|\r?\n)[ \t]*(?:\*\*|__)?CODEX_TASK_COMPLETE(?:\*\*|__)?[.。!！]?\s*$/;
export function taskCompletion(reply: string): { text: string; complete: boolean } {
  const text = reply.replace(COMPLETION_LINE, "");
  return { text: text !== reply ? text.trimEnd() : reply, complete: text !== reply };
}

/** An empty acknowledgement retains the answer. A substantive correction replaces it;
 * length is not evidence of correctness. Tool blocks remain subject to normal validation. */
export function correctedReply(reply: string, correction: string): string {
  const { text } = taskCompletion(correction);
  return text.trim() ? text : reply;
}

/** Only observed page-tool activity or missing output warrants this repair. */
export function replyLeavesTaskOpen(reply: string, contextResyncId?: string, pageToolMessages = 0): boolean {
  return (pageToolMessages > 0 || !reply.trim() || isStaleAcknowledgement(reply))
    && splitNativeToolCallBlocks(reply).blocks.length === 0
    && (contextResyncId === undefined || !reply.includes(contextResyncId));
}
