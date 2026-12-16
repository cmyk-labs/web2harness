import { splitNativeToolCallBlocks } from "../tools/native-tool-call-block";
import { unwrapWritingBlock } from "./response-content";

/** A wall-clock bound for one logical response. Answer length never ends a continuation. */
export const OUTPUT_CONTINUATION_WINDOW_MS = 30 * 60_000;
export const OUTPUT_CONTINUATION_PROMPT = "Continue your previous public final answer exactly where it stopped. Return only the remaining answer text, without repeating earlier text or adding a preamble. Do not call tools or emit tool-call blocks. Preserve the original task, model, and instructions. If you cannot finish from the existing context, say what remains incomplete.";
export const NATIVE_OUTPUT_CONTINUATION_PROMPT = "Continue your previous reply exactly where it stopped. Return only the remaining text, without repeating earlier text or adding a preamble. If the task still needs a Codex tool, finish the interrupted sentence and then return one complete codex_tool_calls block in this reply. Do not use this page's own tools. Preserve the original task, model, and instructions.";
export const COMPACTION_CONTINUATION_PROMPT = "Continue the compaction summary exactly where it stopped. Return only the remaining summary text, without repeating earlier text or adding a preamble. Do not call tools. Preserve the original compaction instruction.";

/** One owned logical response. Reconnects observe the same worker and cannot renew its window. */
export class ChatGptOutputContinuation {
  private readonly segments = new Map<string, string>();
  private attempts = 0;
  private progressed = false;
  private windowEnd?: number;
  get count(): number { return this.attempts; }
  get text(): string { return [...this.segments.values()].join(""); }
  retain(messageId: string, text: string, now = Date.now()): void {
    const previous = this.segments.get(messageId);
    if (previous !== undefined && previous !== text) throw new Error("Incomplete response changed after it was retained");
    // A repeated or empty segment is the model making no headway, whatever its length.
    this.progressed = previous === undefined && text.trim() !== "" && ![...this.segments.values()].includes(text);
    this.segments.set(messageId, text);
    this.windowEnd ??= now + OUTPUT_CONTINUATION_WINDOW_MS;
  }
  canContinue(): boolean {
    return (this.attempts === 0 || this.progressed) && splitNativeToolCallBlocks(this.text).blocks.length === 0;
  }
  expired(now = Date.now()): boolean { return this.windowEnd !== undefined && now >= this.windowEnd; }
  begin(): void {
    if (!this.canContinue()) throw new Error("Output continuation is not available");
    this.attempts++;
  }
  /**
   * Fragments must never combine into an executable batch: any block sits wholly in `text`. The
   * model may open that block straight away although the previous segment stopped mid-line, so a
   * block is separated from it rather than left inside a line where no parser sees it.
   */
  complete(text: string, allowToolCalls = false): string {
    const own = this.attempts ? splitNativeToolCallBlocks(text).blocks.length : 0;
    if (own > 0 && !allowToolCalls) throw new Error("A prose continuation returned a tool-call block");
    const joined = this.text + text;
    const answer = own > 0 && splitNativeToolCallBlocks(joined).blocks.length < own ? `${this.text}\n${text}` : joined;
    if (this.attempts && splitNativeToolCallBlocks(answer).blocks.length !== own) {
      throw new Error("A prose continuation returned a tool-call block");
    }
    return unwrapWritingBlock(answer);
  }
}
