import type { McpRemoteFailure } from "../../../launcher/shared/mcp-remote-error.cjs";
import { launcherCdpFailureMessages } from "../../browser/launcher-cdp-error";
export interface ChatGptWebAdapterErrorOptions {
  status: number;
  errorType: string;
  code: string;
  retryable: boolean;
  cause?: unknown;
  mcpRemote?: McpRemoteFailure;
}

export class ChatGptWebAdapterError extends Error {
  readonly status: number;
  readonly errorType: string;
  readonly code: string;
  readonly retryable: boolean;
  readonly mcpRemote?: McpRemoteFailure;

  constructor(message: string, options: ChatGptWebAdapterErrorOptions) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = "ChatGptWebAdapterError";
    this.status = options.status;
    this.errorType = options.errorType;
    this.code = options.code;
    this.retryable = options.retryable;
    this.mcpRemote = options.mcpRemote;
  }
}

/** Verified public text from an unfinished response, never a tool execution receipt.
 * Text travels on the private helper result channel, not through diagnostic error messages.
 */
export class ChatGptIncompleteResponse extends ChatGptWebAdapterError {
  constructor(
    readonly text: string,
    readonly reason: "max_output_tokens" | "continuation_failed" = "max_output_tokens",
    readonly continuationCount = 0,
    language: "en" | "zh-CN" = "en",
    cause?: unknown,
  ) {
    super(language === "zh-CN"
      ? "ChatGPT 的回答尚未完成，已保留能够验证的公开内容。可以继续此任务；未完成的工具调用没有执行。"
      : "ChatGPT has not finished this answer. Verified public content was preserved. Continue this task to resume; incomplete tool calls were not executed.",
    { status: 502, errorType: "upstream_error", code: "chatgpt_output_limit", retryable: false, cause });
    this.name = "ChatGptIncompleteResponse";
  }
}

export function chatGptMarkdownFailure(language: "en" | "zh-CN" = "en", cause?: unknown): ChatGptWebAdapterError {
  return new ChatGptWebAdapterError(language === "zh-CN"
    ? "网页回答未能完整提取、转换或可靠交付。若浏览器中仍有失败页面，可使用“复制回答”保存未经验证的可见文本。"
    : "The Web answer could not be fully extracted, converted or reliably delivered. If the failed page is still available, use Copy answer to save its unverified visible text.",
  { status: 502, errorType: "server_error", code: "browser_stream_inconsistent", retryable: false, cause });
}

/** Upstream truncation was observed, but no independently verified public partial is available. */
export function chatGptOutputLimitFailure(language: "en" | "zh-CN" = "en"): ChatGptWebAdapterError {
  return new ChatGptWebAdapterError(language === "zh-CN"
    ? "ChatGPT 在完成前截断了本次回复，但现有证据不足以可靠交付公开正文。未执行残缺工具调用，也未用不完整摘要替换历史。请在当前任务中继续。"
    : "ChatGPT stopped this reply before finishing, but the available evidence could not verify public text for delivery. Incomplete tool calls were not executed and incomplete summaries did not replace history. Continue the current task.",
  { status: 502, errorType: "server_error", code: "chatgpt_output_limit", retryable: false });
}

export function chatGptPublicAnswerMissing(cause?: unknown): ChatGptWebAdapterError {
  return new ChatGptWebAdapterError("ChatGPT ended this turn without a verifiable public final answer. Existing tool results were preserved; the task was not resent.", {
    status: 502, errorType: "upstream_error", code: "chatgpt_public_answer_missing", retryable: false, ...(cause === undefined ? {} : { cause }),
  });
}

// Fixed, payload-free causes survive the broker/helper boundaries. An accepted Web request is
// never safe to resend merely because its response could not be observed or validated.
const responseFailureMessages = {
  ...launcherCdpFailureMessages,
  chatgpt_empty_response: "ChatGPT ended this Web round without a usable reply or an accepted tool call.",
  chatgpt_assistant_turn_missing: "ChatGPT accepted the message but did not expose its assistant turn in the DOM.",
  chatgpt_request_network_failed: "The ChatGPT request failed on the network before a complete response arrived. The task was not resent.",
  chatgpt_completion_unconfirmed: "ChatGPT stopped making visible progress without a verified completion. The task was not resent.",
  chatgpt_dom_unresponsive: "ChatGPT accepted the message, but its DOM remained unresponsive after the allowed same-page rebinds.",
  chatgpt_response_timeout: "The ChatGPT Web round exceeded its configured response deadline.",
  chatgpt_response_extraction_timeout: "ChatGPT finished generating, but the complete final content could not be obtained within the extraction deadline.",
} as const;
export type ChatGptResponseFailureCode = keyof typeof responseFailureMessages;

export function isChatGptResponseFailureCode(code: unknown): code is ChatGptResponseFailureCode {
  return typeof code === "string" && Object.hasOwn(responseFailureMessages, code);
}

export function chatGptResponseFailure(code: ChatGptResponseFailureCode, cause?: unknown): ChatGptWebAdapterError {
  return new ChatGptWebAdapterError(responseFailureMessages[code], {
    status: 502, errorType: "server_error", code, retryable: false, ...(cause === undefined ? {} : { cause }),
  });
}

// Only the compaction owner may signal this after the broker accepts its one-shot handoff.
// It cancels browser observation, while the accepted summary remains the native result.
export class ChatGptCompactionHandoffAccepted extends DOMException {
  constructor() {
    super("Structured compaction handoff accepted", "AbortError");
  }
}

export function chatGptBrowserTabClosedError(): ChatGptWebAdapterError {
  return new ChatGptWebAdapterError(
    "The ChatGPT browser tab was closed, so the Codex turn was cancelled.",
    {
      status: 499,
      errorType: "client_closed_request",
      code: "client_cancelled",
      retryable: false,
    },
  );
}

export function chatGptTurnSupersededError(): ChatGptWebAdapterError {
  return new ChatGptWebAdapterError(
    "A newer Codex instruction superseded this ChatGPT response.",
    { status: 499, errorType: "client_closed_request", code: "client_cancelled", retryable: false },
  );
}

export function chatGptStoppedThinkingError(): ChatGptWebAdapterError {
  return new ChatGptWebAdapterError(
    "ChatGPT displayed 'Stopped thinking' and could not continue this response. "
    + "A ChatGPT Web usage limit may have been reached. Check the ChatGPT tab for the exact reason before retrying.",
    {
      status: 502,
      errorType: "server_error",
      code: "chatgpt_stopped_thinking",
      retryable: false,
    },
  );
}

export function chatGptRetainedConversationUnavailableError(): ChatGptWebAdapterError {
  return new ChatGptWebAdapterError(
    "The retained ChatGPT conversation is no longer available.",
    {
      status: 409,
      errorType: "invalid_request_error",
      code: "compaction_source_unavailable",
      retryable: false,
    },
  );
}
