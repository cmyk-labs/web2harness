import { replyRecovery } from "./browser/reply-recovery";
import { diagnosticContext, diagnosticError, diagnosticEvent, diagnosticReference } from "../../diagnostics";
import { abortWithDiagnostic } from "../../interruption-diagnostics";
import { ChatGptPublicTextEvidence } from "./public-text-evidence";
import { chatGptWebQueueModel } from "../../models/chatgpt-web-queue-model";
import { CompletionFenceWait } from "./tools/completion-fence";
import { withQueuedRequest, queueRequest, NativeQueueDelivery, type QueueTicket } from "../../browser/request-queue-client";
import type { NativeDeliveryState } from "../../../launcher/shared/request-scheduler.cjs";
import { setTimeout as waitDelay } from "node:timers/promises";
import { nativeCallsAvailable, validateToolCallBatch } from "./tools/tool-call-policy";
import { requireLicense } from "../../licensing/service";
import { LicenseError } from "../../licensing/schema";
import { createHash, randomBytes } from "node:crypto";
import { mcpScope } from "../../../launcher/shared/mcp-scope.cjs";
import { resolve, dirname, join } from "node:path";
import { CHATGPT_WEB_PLATFORM_RESERVE_TOKENS, isChatGptWebZeroRiskBackendModel } from "../../models/chatgpt-web-models";
import { defaultBrokerEndpoint, expandUserPath, resolveBrokerEndpoint } from "../../config";
import {
  cancelLauncherManualTurn,
  endLauncherManualTurn,
  LauncherBrowserTurnCancelledError,
  LauncherManualTurnFailedError,
  LauncherManualTurnTimedOutError,
  markLauncherManualTurnStarted,
  releaseLauncherRetainedConversation,
  startLauncherManualTurn,
  waitForLauncherManualSent,
  waitForLauncherManualFinished,
  waitForLauncherManualTerminal,
  type LauncherManualTurnEnd,
  type LauncherManualTurnOwner,
  type LauncherManualTurnStart,
} from "../../browser/launcher-client";
import { type AdapterEvent, type CodexContentPart, type CodexParsedRequest, type CodexProviderConfig, type CodexToolResultMessage, type CodexUsage } from "../../types";
import type { ProviderAdapter } from "../base";
import { parseDataUrl } from "../image";
import { ChatGptIncompleteResponse, ChatGptWebAdapterError } from "./adapter-error";
import { splitNativeToolCallBlocks } from "./tools/native-tool-call-block";
import { ChatGptBrowserWorker } from "./browser/browser-worker";
import { extractChatGptThreadSpawnLineage, extractChatGptTurnEnvironment, extractChatGptTurnIdentity, priorChatGptAbortedTurnIds } from "./prompt/environment";
import { getCodexHome } from "../../codex/integration-shared";
import { NativeTurnLifecycleReader } from "../../codex/turn-lifecycle";
import { resolveCodexSubagentLifecyclePath } from "./prompt/codex-rollout-environment";
import { NativeSubagentLifecycle } from "./tools/native-turn-lifecycle";
import { CHATGPT_WEB_LUNA_MODEL_ID, CHATGPT_WEB_MODEL_ID, resolveChatGptWebModelMode, type ChatGptWebCapabilities, type ChatGptWebModelMode } from "./model";
import { handoffProtocol } from "../../../launcher/shared/handoff-protocol.cjs";
import { isContextBudget } from "../../../launcher/shared/context-budget-values";
import { nativeToolCorrections } from "./tools/native-tool-corrections";
import {
  parseNativeToolCallReply,
  nativeToolCallIssueDiagnostics,
  type NativeToolCall,
} from "./tools/native-tool-call-block";
import { chatGptReadOnlyContextWarning, compileChatGptWebPrompt, type CompiledChatGptWebPrompt } from "./prompt/compile";
import { estimateCompiledChatGptWebInputTokens } from "./prompt/input-tokens";
import { createChatGptStructuredOutputValidator } from "./output-validation";
import { chatGptWebTurnRetryPolicy } from "./retry-policy";
import { withLauncherRuntimeParameters } from "../../browser/runtime-parameters";
import { TurnBroker, type BrokerToolRequest, type BrokerToolResult, type TurnBrokerOwner } from "./tools/turn-broker";
import { ChatGptTextFeed, ChatGptTraceFeed, chatGptCompactionSourceExecutionKey, chatGptInstructionLineage, chatGptThreadOwnershipKey, chatGptTurnExecutionKey, chatGptTurnRetryKey, chatGptTurnRoundKey, chatGptTurnSessions, type ChatGptBrowserOutcome, type ChatGptTraceEvent, type ChatGptTurnRuntime, type ChatGptTurnSession } from "./tools/turn-execution";
import { estimateChatGptWebUsage, type ChatGptWebRoundEvidence } from "./usage";
import { ChatGptThreadEnvironmentStore } from "./prompt/thread-environment";
import { savedChatTask } from "./conversation/saved-chat-task";
import { contextResyncError, contextResyncOverflowError, contextResyncProgress, contextResyncReplayCandidate, parseContextResyncReply } from "./conversation/context-resync";
import { ChatGptExternalTurnProgress } from "./tools/turn-progress";
import {
  canonicalizeCompactionHandoff,
  cancelStructuredCompactionNativeTurn,
  hasStructuredCompactionNativeTurn,
  existingStructuredCompactionRun,
  CompactionStageTimers,
  withCompactionOwnerRelease,
  requestRetainedCompactionHandoff,
  runStructuredCompactionOnce,
  settleActiveCompactionSource,
  settleActiveZeroRiskCompactionSource,
} from "./conversation/compaction-handoff";
import {
  chatGptConversationKey,
  retainedConversationResumeRequest,
  rememberRetainedConversationSource,
  forgetRetainedConversationSource,
} from "./conversation/conversation-key";

// Sessions survive HTTP reconnects and adapter instances; the queue capability follows that
// same runtime, without persisting secrets or looking up an unrelated browser owner.
const nativeQueueDeliveries = new WeakMap<ChatGptTurnRuntime, NativeQueueDelivery>();
const nativeSubagentLifecycle = new NativeSubagentLifecycle((stage, threadId, turnId) => {
  // The shared timer must not attribute another child's cleanup to its creating HTTP request.
  diagnosticContext.run({}, () => diagnosticEvent("warning", "codex.subagent_lifecycle_unavailable", {
    stage, groupId: diagnosticReference(threadId), roundRef: diagnosticReference(turnId),
  }));
});

export function closeNativeSubagentLifecycle(): void {
  nativeSubagentLifecycle.close();
}

function observeNativeSubagent(parsed: CodexParsedRequest): void {
  const lineage = extractChatGptThreadSpawnLineage(parsed), turnId = extractChatGptTurnIdentity(parsed).turnId;
  if (!lineage || !turnId) return;
  const codexHome = getCodexHome();
  if (nativeSubagentLifecycle.has(codexHome, lineage.threadId, turnId)) return;
  let reader: NativeTurnLifecycleReader | undefined;
  try {
    const rolloutPath = resolveCodexSubagentLifecyclePath({ codexHome, lineage });
    if (rolloutPath) reader = new NativeTurnLifecycleReader({ codexHome, rolloutPath,
      threadId: lineage.threadId, turnId, parentThreadId: lineage.parentThreadId });
  } catch {
    // Observation failures cannot establish cancellation or authorize a wider filesystem search.
  }
  if (!reader) {
    diagnosticEvent("warning", "codex.subagent_lifecycle_unavailable", {
      stage: "binding", groupId: diagnosticReference(lineage.threadId), roundRef: diagnosticReference(turnId),
    });
    return;
  }
  nativeSubagentLifecycle.watch({ namespace: codexHome, threadId: lineage.threadId, turnId,
    parentThreadId: lineage.parentThreadId, reader,
    hasScope: () => chatGptTurnSessions.hasNativeTurn(lineage.threadId, turnId)
      || hasStructuredCompactionNativeTurn(lineage.threadId, turnId),
    prepare: terminal => {
      const context = { groupId: diagnosticReference(terminal.threadId), roundRef: diagnosticReference(terminal.turnId), outcome: terminal.kind };
      return diagnosticContext.run(context, () => {
        diagnosticEvent("info", "codex.subagent_terminal_observed");
        const cleanup = chatGptTurnSessions.prepareNativeTerminalRetirement(terminal.threadId, terminal.turnId, terminal.kind);
        const compaction = cancelStructuredCompactionNativeTurn(terminal.threadId, terminal.turnId,
          new DOMException(`Native Codex subagent turn ${terminal.kind}`, "AbortError"));
        return () => diagnosticContext.run(context, () => Promise.all([cleanup(), compaction.settlement]).then(() => {
          diagnosticEvent("info", "codex.subagent_browser_cleanup_settled");
        }));
      });
    },
  });
}

function brokerSocketPath(provider: CodexProviderConfig): string {
  const configured = provider.chatgptWeb?.brokerSocketPath?.trim();
  return resolveBrokerEndpoint(configured || defaultBrokerEndpoint());
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void; reject: (error: Error) => void } {
  let resolvePromise!: (value: T) => void;
  let rejectPromise!: (error: Error) => void;
  const promise = new Promise<T>((resolveDeferred, rejectDeferred) => {
    resolvePromise = resolveDeferred;
    rejectPromise = rejectDeferred;
  });
  // This capability can reject before prepare runs, after the Responses observer has
  // disconnected. Its runtime owns the rejection even when no caller awaits the token.
  // Observe immediately without replacing the original promise: later awaiters must
  // still receive the same cancellation/preparation error, never a successful token.
  void promise.catch(() => {});
  return { promise, resolve: resolvePromise, reject: rejectPromise };
}

function abortError(signal?: AbortSignal): Error {
  if (signal?.reason instanceof ChatGptWebAdapterError) return signal.reason;
  return new DOMException("ChatGPT web turn aborted", "AbortError");
}

function withAbort<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(abortError(signal));
  return new Promise<T>((resolveWait, rejectWait) => {
    const onAbort = () => rejectWait(abortError(signal));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      value => {
        signal.removeEventListener("abort", onAbort);
        resolveWait(value);
      },
      error => {
        signal.removeEventListener("abort", onAbort);
        rejectWait(error);
      },
    );
  });
}

function cancellableBrowserTurn(
  run: Promise<string>,
  controller: AbortController,
  compactionStages?: CompactionStageTimers,
): { browser: Promise<string>; physicalSettlement: Promise<void>; cancel: (reason?: Error) => void } {
  const interruptionContext = { ...diagnosticContext.getStore() };
  let rejectCancellation!: (error: Error) => void;
  const cancellation = new Promise<never>((_resolve, reject) => {
    rejectCancellation = reject;
  });
  let cancellationRejected = false;
  const browser = Promise.race([run, cancellation]);
  return {
    // Cancellation wins immediately even while the detached Playwright helper is still unwinding.
    // The helper keeps the same abort signal and remains responsible for its normal end/cleanup
    // handshake, but the Codex Responses turn no longer waits on that process cleanup.
    browser: compactionStages
      ? withAbort(browser, compactionStages.signal).catch(error => {
        if (!controller.signal.aborted) abortWithDiagnostic(controller, "compaction_stage_abort", error, { ...interruptionContext, error: diagnosticError(error) });
        throw error;
      }).finally(() => compactionStages.dispose())
      : browser,
    // `browser` is the fast client-facing result. Replacement ownership must wait for the actual
    // worker promise, whose finally block completes the launcher /turn/end handshake.
    physicalSettlement: run.then(() => undefined, () => undefined),
    cancel(reason?: Error) {
      if (!controller.signal.aborted) abortWithDiagnostic(controller, "adapter_cancel", reason, { ...interruptionContext, explicitReason: !!reason,
        ...(reason ? { error: diagnosticError(reason) } : {}) });
      // Explicit targeted cancellation ends the Codex Responses turn immediately. Generic
      // retirement (client disconnect or compaction replacement) still waits for the helper's
      // cleanup handshake before a replacement browser may start.
      if (reason && !cancellationRejected) {
        cancellationRejected = true;
        rejectCancellation(reason);
      }
    },
  };
}

export interface ChatGptZeroRiskManualControl {
  waitFinished(descriptorPath: string, owner: LauncherManualTurnOwner, signal?: AbortSignal): Promise<void>;
  start(descriptorPath: string, activity: LauncherManualTurnStart): Promise<unknown>;
  waitSent(
    descriptorPath: string,
    owner: LauncherManualTurnOwner,
    options?: { abortSignal?: AbortSignal; timeoutMs?: number },
  ): Promise<unknown>;
  waitTerminal(
    descriptorPath: string,
    owner: LauncherManualTurnOwner,
    options?: { abortSignal?: AbortSignal; timeoutMs?: number },
  ): Promise<{ status: "cancelled" | "failed" }>;
  markStarted(descriptorPath: string, owner: LauncherManualTurnOwner): Promise<void>;
  end(descriptorPath: string, activity: LauncherManualTurnEnd): Promise<unknown>;
  cancel(descriptorPath: string, owner: LauncherManualTurnOwner): Promise<void>;
}

const launcherZeroRiskManualControl: ChatGptZeroRiskManualControl = {
  waitFinished: waitForLauncherManualFinished,
  start: startLauncherManualTurn,
  waitSent: waitForLauncherManualSent,
  waitTerminal: waitForLauncherManualTerminal,
  markStarted: markLauncherManualTurnStarted,
  end: endLauncherManualTurn,
  cancel: cancelLauncherManualTurn,
};

function safeManualAdapterError(error: unknown): Error {
  if (error instanceof DOMException && error.name === "AbortError") return error;
  if (error instanceof ChatGptWebAdapterError) return error;
  if (error instanceof LauncherManualTurnTimedOutError) {
    return new ChatGptWebAdapterError(error.message, {
      status: 408,
      errorType: "invalid_request_error",
      code: "manual_handoff_timeout",
      retryable: false,
    });
  }
  if (error instanceof LauncherBrowserTurnCancelledError) {
    return new ChatGptWebAdapterError(error.message, {
      status: 409,
      errorType: "invalid_request_error",
      code: "manual_turn_cancelled",
      retryable: false,
    });
  }
  if (error instanceof LauncherManualTurnFailedError) {
    return new ChatGptWebAdapterError(error.message, {
      status: 502,
      errorType: "server_error",
      code: "manual_launcher_failed",
      retryable: false,
    });
  }
  return error instanceof Error ? error : new Error(String(error));
}

function safeManualTerminalError(status: "cancelled" | "failed"): ChatGptWebAdapterError {
  if (status === "cancelled") {
    return new ChatGptWebAdapterError("The Zero Risk browser turn was cancelled in the Launcher", {
      status: 409,
      errorType: "invalid_request_error",
      code: "manual_turn_cancelled",
      retryable: false,
    });
  }
  return new ChatGptWebAdapterError("The Zero Risk browser tab failed before ChatGPT completed the turn", {
    status: 502,
    errorType: "server_error",
    code: "manual_launcher_failed",
    retryable: false,
  });
}

export function chatGptWebExecutionNamespace(provider: CodexProviderConfig): string {
  const { uiLanguage: _uiLanguage, ...web } = provider.chatgptWeb ?? {};
  return createHash("sha256").update(JSON.stringify({
    baseUrl: provider.baseUrl,
    chatgptWeb: web,
  })).digest("hex");
}

export function chatGptWebTraceId(provider: CodexProviderConfig, parsed: CodexParsedRequest): string {
  const namespace = chatGptWebExecutionNamespace(provider);
  // Round-specific ownership must not skip canonical native-turn/revision validation.
  // The HTTP boundary relies on its conflict error to reject stopped or forged continuations.
  chatGptTurnExecutionKey(parsed);
  // The logical response key survives compaction so a final answer that won the handoff race
  // can still be replayed. A new physical browser owner must instead belong to the new context
  // epoch; otherwise Zero Risk correctly rejects it against the previous owner's completion.
  const conversation = parsed._compactionRequest ? undefined : chatGptConversationKey(parsed, namespace);
  return createHash("sha256")
    .update(`${namespace}:${chatGptTurnRoundKey(parsed)}`)
    .update(conversation ? `:${conversation}` : "")
    .digest("hex")
    .slice(0, 12);
}

function structuredContent(text: string): unknown | undefined {
  try {
    const parsed: unknown = JSON.parse(text);
    return parsed !== null && typeof parsed === "object" ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function brokerContent(content: string | CodexContentPart[]): unknown[] {
  if (typeof content === "string") return [{ type: "text", text: content }];
  return content.map(part => {
    if (part.type === "text") return { type: "text", text: part.text };
    if (part.type === "file") return { type: "resource", resource: { uri: `attachment:${encodeURIComponent(part.filename)}`, mimeType: part.mimeType, blob: part.data } };
    const parsed = parseDataUrl(part.imageUrl);
    if (parsed) return { type: "image", data: parsed.base64, mimeType: parsed.mediaType };
    return { type: "resource_link", uri: part.imageUrl, name: "Codex tool image", mimeType: "image/*" };
  });
}

function brokerResult(message: CodexToolResultMessage): BrokerToolResult {
  const content = brokerContent(message.content);
  const text = typeof message.content === "string"
    ? message.content
    : message.content.filter(part => part.type === "text").map(part => part.text).join("\n");
  const structured = structuredContent(text);
  return {
    content,
    ...(structured !== undefined ? { structuredContent: structured } : {}),
    ...(message.isError ? { isError: true } : {}),
  };
}

function emitToolBatch(requests: BrokerToolRequest[], usage: CodexUsage, emit: (event: AdapterEvent) => void): void {
  for (const request of requests) {
    emit({ type: "tool_call_start", id: request.callId, name: request.wireName });
    emit({
      type: "tool_call_delta",
      arguments: request.freeform
        ? JSON.stringify({ input: request.input ?? "" })
        : JSON.stringify(request.arguments ?? {}),
    });
    emit({ type: "tool_call_end" });
  }
  emit({ type: "done", stopReason: "tool_use", endTurn: false, usage });
}

function emitBrowserCompletion(outcome: ChatGptBrowserOutcome, usage: CodexUsage, emit: (event: AdapterEvent) => void): void {
  if (outcome.type === "error") throw outcome.error;
  emit({ type: "done", stopReason: "stop", endTurn: true, usage });
}

function emitTraceEvents(trace: ChatGptTraceEvent[], emit: (event: AdapterEvent) => void): void {
  for (const event of trace) {
    if (!event.continuation) emit({ type: "assistant_boundary" });
    if (event.kind === "commentary") {
      emit({ type: "text_delta", text: event.text, phase: "commentary" });
    } else {
      emit({ type: "thinking_delta", thinking: event.text });
    }
  }
}

function emitTextDeltas(deltas: string[], emit: (event: AdapterEvent) => void): void {
  for (const text of deltas) emit({ type: "text_delta", text, phase: "final_answer" });
}

function emitReadOnlyContextWarning(
  parsed: CodexParsedRequest,
  capabilities: ChatGptWebCapabilities,
  emit: (event: AdapterEvent) => void,
): void {
  const warning = chatGptReadOnlyContextWarning(parsed, capabilities);
  if (!warning) return;
  emit({ type: "assistant_boundary" });
  emit({ type: "text_delta", text: warning, phase: "commentary" });
  emit({ type: "assistant_boundary" });
}

function replayEvents(events: AdapterEvent[], emit: (event: AdapterEvent) => void): void {
  for (const event of events) emit(event);
}

function submittedTurnFailure(session: ChatGptTurnSession, error: unknown): Error {
  const normalized = error instanceof Error ? error : new Error(String(error));
  if (normalized instanceof ChatGptWebAdapterError) return normalized;
  const phase = session.runtime.submission?.phase;
  if (!phase || phase === "prepared") return normalized;
  const ambiguous = phase === "send_activated";
  return new ChatGptWebAdapterError(
    ambiguous
      ? "ChatGPT did not confirm that the prompt was sent. Check the ChatGPT tab before continuing."
      : "ChatGPT stopped responding after the task started. Check the ChatGPT tab before continuing.",
    {
      status: 502,
      errorType: "server_error",
      code: ambiguous ? "chatgpt_submission_ambiguous" : "chatgpt_submitted_turn_failed",
      retryable: false,
      cause: normalized,
    },
  );
}

function currentToolResults(parsed: CodexParsedRequest, session: ChatGptTurnSession): CodexToolResultMessage[] {
  const byId = new Map<string, CodexToolResultMessage>();
  for (const message of parsed.context.messages) {
    if (message.role !== "toolResult" || !session.hasOutstanding(message.toolCallId)) continue;
    if (byId.has(message.toolCallId)) throw new Error(`Codex returned duplicate results for tool call ${message.toolCallId}`);
    byId.set(message.toolCallId, message);
  }
  return [...byId.values()];
}


/** Keep the Responses bridge alive during every awaited phase of a browser turn. */
export const CHATGPT_WEB_ADAPTER_HEARTBEAT_MS = 10_000;

/** Locally minted call ids are opaque to Codex; uniqueness per emission is the only wire rule. */
function nativeToolCallId(): string {
  return `callw_${randomBytes(16).toString("hex")}`;
}

function nativeBrokerRequest(call: NativeToolCall): BrokerToolRequest {
  return call.freeform
    ? {
      callId: nativeToolCallId(),
      wireName: call.wireName,
      freeform: true,
      input: typeof call.arguments.input === "string" ? call.arguments.input : "",
    }
    : {
      callId: nativeToolCallId(),
      wireName: call.wireName,
      freeform: false,
      arguments: call.arguments,
    };
}

function nativeContractId(parsed: CodexParsedRequest): string {
  return createHash("sha256").update(JSON.stringify({
    tools: parsed.context.tools ?? [], toolChoice: parsed.options.toolChoice,
    parallelToolCalls: parsed.options.parallelToolCalls, outputFormat: parsed.options.outputFormat,
  })).digest("hex");
}

function classifyNativeReply(parsed: CodexParsedRequest, answer: string) {
  const reply = parseNativeToolCallReply(answer, parsed.context.tools ?? []);
  const requests = reply.calls.map(nativeBrokerRequest);
  if (!reply.issues.length) {
    try { validateToolCallBatch(parsed, requests); }
    catch (error) {
      reply.issues.push({ callIndex: null, category: "batch_constraints", problem: error instanceof Error ? error.message : String(error) });
    }
  }
  return { reply, requests };
}

// One admission owns one decision. A new round may legitimately choose identical calls.
const pendingNativeReplies = new WeakMap<NativeQueueDelivery, {
  answer: string; contractId: string; decision: ReturnType<typeof classifyNativeReply>;
}>();

export function createChatGptWebAdapter(
  provider: CodexProviderConfig,
  dependencies: {
    broker?: TurnBrokerOwner;
    zeroRiskManualControl?: ChatGptZeroRiskManualControl;
  } = {},
): ProviderAdapter {
  provider = withLauncherRuntimeParameters(provider);
  const worker = ChatGptBrowserWorker.forProvider(provider);
  const broker = dependencies.broker ?? TurnBroker.forSocket(brokerSocketPath(provider));
  const zeroRiskManualControl = dependencies.zeroRiskManualControl ?? launcherZeroRiskManualControl;
  const structuredBroker = broker instanceof TurnBroker ? broker : undefined;
  const timeoutMs = provider.chatgptWeb?.turnTimeoutMs;
  const experimentalSkillAttachments = provider.chatgptWeb?.experimentalSkillAttachments;
  if (experimentalSkillAttachments !== undefined && typeof experimentalSkillAttachments !== "boolean") {
    throw new Error("ChatGPT skill attachments preference must be a boolean");
  }
  if (experimentalSkillAttachments && provider.chatgptWeb?.browserInteractionMode === "manual") {
    throw new Error("Skills as files is unavailable in Zero Risk mode");
  }
  const experimentalContextFiles = provider.chatgptWeb?.experimentalContextFiles;
  if (experimentalContextFiles !== undefined && typeof experimentalContextFiles !== "boolean") {
    throw new Error("ChatGPT Context as File preference must be a boolean");
  }
  if (experimentalContextFiles && provider.chatgptWeb?.browserInteractionMode === "manual") {
    throw new Error("Context as File is unavailable in Zero Risk mode");
  }
  const experimentalContextTripleBudget = provider.chatgptWeb?.experimentalContextTripleBudget;
  if (experimentalContextTripleBudget !== undefined && typeof experimentalContextTripleBudget !== "boolean") {
    throw new Error("ChatGPT triple context budget preference must be a boolean");
  }
  const contextBudget = provider.chatgptWeb?.contextBudget;
  if (contextBudget !== undefined && !isContextBudget(contextBudget)) {
    throw new Error("ChatGPT context budget must be web, standard or triple");
  }
  const configuredCapabilities: ChatGptWebCapabilities = {
    localToolsEnabled: provider.chatgptWeb?.localToolsEnabled === true,
    nativeToolsEnabled: provider.chatgptWeb?.nativeToolsEnabled === true,
    solAvailable: provider.chatgptWeb?.solAvailable !== false,
    extraHighAvailable: provider.chatgptWeb?.extraHighAvailable === true,
    proAvailable: provider.chatgptWeb?.proAvailable === true,
    experimentalContextFiles: experimentalContextFiles === true,
    experimentalContextTripleBudget: experimentalContextTripleBudget === true,
    ...(contextBudget ? { contextBudget } : {}),
    ...(provider.chatgptWeb?.contextWindows ? { contextWindows: { ...provider.chatgptWeb.contextWindows } } : {}),
  };
  const manualInteraction = provider.chatgptWeb?.browserInteractionMode === "manual";
  const mcpHandoffProtocol = handoffProtocol(provider.chatgptWeb?.mcpHandoffProtocol);
  const freshConversationPerTurn = provider.chatgptWeb?.experimentalFreshConversationPerTurn === true;
  if (provider.chatgptWeb?.experimentalFreshConversationPerTurn !== undefined
    && typeof provider.chatgptWeb.experimentalFreshConversationPerTurn !== "boolean") {
    throw new Error("ChatGPT fresh conversation preference must be a boolean");
  }
  if (freshConversationPerTurn && manualInteraction) {
    throw new Error("Fresh browser conversations per turn is available only in automatic mode");
  }
  const executionNamespace = chatGptWebExecutionNamespace(provider);
  const retainedLauncherDescriptor = provider.chatgptWeb?.browserHost === "launcher"
    && provider.chatgptWeb.browserHostDescriptorPath
      ? resolve(expandUserPath(provider.chatgptWeb.browserHostDescriptorPath))
      : undefined;
  if (structuredBroker && retainedLauncherDescriptor) structuredBroker.configureHandoffJournal(join(dirname(retainedLauncherDescriptor), "handoff-deliveries"));
  if (manualInteraction) {
    if (!configuredCapabilities.localToolsEnabled) {
      throw new Error("ChatGPT Zero Risk requires MCP Bridge");
    }
    if (!retainedLauncherDescriptor) {
      throw new Error("ChatGPT Zero Risk requires the Launcher browser host");
    }
  }
  const environmentStore = new ChatGptThreadEnvironmentStore(
    provider.chatgptWeb?.threadEnvironmentStatePath
      ? resolve(expandUserPath(provider.chatgptWeb.threadEnvironmentStatePath))
      : undefined,
  );

  /** The retained browser conversation for a tool-capable round. */
  const retainedConversationKey = (
    parsed: CodexParsedRequest,
    mode: Pick<ChatGptWebModelMode, "localTools" | "nativeTools">,
  ): string | undefined => {
    if (parsed._compactionRequest || freshConversationPerTurn || parsed.modelId === CHATGPT_WEB_LUNA_MODEL_ID
      || !(mode.localTools || mode.nativeTools) || !retainedLauncherDescriptor) return undefined;
    return chatGptConversationKey(parsed, executionNamespace);
  };
  const startRuntime = (
    parsed: CodexParsedRequest,
    environment: ReturnType<typeof extractChatGptTurnEnvironment> | undefined,
    traceId: string,
    turnCapabilities: ChatGptWebCapabilities,
    hooks: { onQueueDispatched?: () => void; nativeToolCallCorrection?: string } = {},
  ): ChatGptTurnRuntime => {
    const manualRequest = isChatGptWebZeroRiskBackendModel(parsed.modelId);
    if (manualRequest !== manualInteraction) {
      throw new Error(
        manualInteraction
          ? "ChatGPT Zero Risk requires the Zero Risk Web model route"
          : "The Zero Risk Web model route requires ChatGPT Zero Risk interaction mode",
      );
    }
    const mode = manualRequest
      ? { localTools: true, nativeTools: false }
      : resolveChatGptWebModelMode(parsed.modelId, parsed.options.reasoning, turnCapabilities);
    const savedChat = !manualRequest && provider.chatgptWeb?.useSavedChats === true
      && retainedLauncherDescriptor ? savedChatTask(parsed) : undefined;
    let conversationKey = retainedConversationKey(parsed, mode);
    const resumeInput = conversationKey
      ? retainedConversationResumeRequest(parsed, conversationKey, { omitUnchanged: !manualRequest })
      : undefined;
    const retainConversation = conversationKey !== undefined;
    const queueAttempt = chatGptWebTurnRetryPolicy.attempt(`${executionNamespace}:${chatGptTurnRetryKey(parsed)}`);
    const preparationIdentity = {
      attachmentTimeoutMs: (provider.chatgptWeb?.runtimeParameters?.attachmentMinutes ?? 2) * 60_000,
      preparationKey: createHash("sha256").update(`${executionNamespace}:${chatGptTurnRoundKey(parsed)}`).digest("hex"),
      // A model/error retry must not receive another initialization recovery budget.
      allowPreparationRecovery: queueAttempt === 0 && !parsed._compactionRequest,
    };
    // Reconnects retain their receipt. A bounded, explicitly retryable rejection (for example an
    // invalid native block that emitted no tools) needs a new admission after the old page settles.
    // The process-local counter starts at zero after restart, so it cannot bypass durable receipts.
    const queueExecutionKey = `${executionNamespace}:${chatGptTurnRoundKey(parsed)}`
      + (queueAttempt > 0 ? `:retry:${queueAttempt}` : "");
    const scheduling = {
      id: createHash("sha256").update(queueExecutionKey).digest("hex"),
      groupId: extractChatGptTurnIdentity(parsed).threadId ?? chatGptThreadOwnershipKey(parsed),
      model: chatGptWebQueueModel(parsed.modelId, parsed._chatgptModelFamily, parsed.options.reasoning),
      mode: manualRequest ? "manual" : mode.localTools ? "mcp-bridge" : mode.nativeTools ? "native-tools" : "browser-only",
      ...(parsed.options.reasoning ? { effort: parsed.options.reasoning } : {}),
      bytes: Buffer.byteLength(JSON.stringify(parsed)),
      ...(!manualRequest && mode.localTools ? {
        mcpScope: mcpScope(provider.chatgptWeb?.mcpTunnelId ?? executionNamespace, provider.chatgptWeb?.appName),
        connectorName: provider.chatgptWeb?.appName ?? "MCP Bridge", retryAttempt: Math.min(2, queueAttempt),
      } : {}),
    };
    const releaseRetainedConversation = conversationKey && retainedLauncherDescriptor
      ? async () => {
        const key = conversationKey;
        if (!key) return;
        // A rejected reply must lose reuse eligibility even if physical release fails.
        // Retirement tracks cleanup separately; keeping a source usable is not a retry receipt.
        forgetRetainedConversationSource(key);
        await releaseLauncherRetainedConversation(retainedLauncherDescriptor, key);
      }
      : undefined;
    const releaseRetainedTurn = conversationKey && retainedLauncherDescriptor
      ? async () => {
        const key = conversationKey;
        if (!key) return;
        const released = await releaseLauncherRetainedConversation(
          retainedLauncherDescriptor, key, undefined, traceId,
        );
        if (released > 0) forgetRetainedConversationSource(key);
      }
      : undefined;
    const compileOptionsFor = (input: CodexParsedRequest) => {
      if (manualRequest) return {};
      return {
        ...(mode.localTools ? { toolBatchHandoff: true, handoffProtocol: mcpHandoffProtocol } : {}),
        experimentalSkillAttachments,
        ...(hooks.nativeToolCallCorrection !== undefined
          ? { nativeToolCallCorrection: hooks.nativeToolCallCorrection }
          : {}),
        experimentalContextFiles,
        ...(mode.nativeTools && retainConversation && input === parsed ? { conversationOpening: true } : {}),
        // Staging is always available; the preference controls only the file fallback. MCP Bridge
        // attaches its connector to every message, so it keeps the context file.
        ...(!mode.localTools ? { stagedContext: true } : {}),
      };
    };
    // Estimated size of the last prepared prompt, which is the one the browser sent.
    let sentPromptTokens: number | undefined;
    let conversationInputTokens: number | undefined;
    const recordSentPrompt = (compiled: CompiledChatGptWebPrompt): void => {
      if (conversationKey) sentPromptTokens = estimateCompiledChatGptWebInputTokens(compiled, parsed.modelId) - CHATGPT_WEB_PLATFORM_RESERVE_TOKENS;
    };
    const finalizeBrowserReply = (browser: Promise<string>, reused?: () => boolean | undefined): Promise<string> => browser.then(async answer => {
      if (conversationKey) {
        conversationInputTokens = rememberRetainedConversationSource(parsed, executionNamespace, conversationKey,
          { answer, reused: reused?.(), sentTokens: sentPromptTokens });
      }
      return answer;
    });
    const browserAbort = new AbortController();
    const interruptionContext = { ...diagnosticContext.getStore(), traceId };
    const compactionStages = parsed._compactionRequest ? new CompactionStageTimers(browserAbort.signal) : undefined;
    let browserOwnerSettled = false;
    const trackBrowserOwner = (browser: Promise<string>): Promise<string> => browser.finally(() => {
      browserOwnerSettled = true;
    });
    const trace = new ChatGptTraceFeed();
    const text = new ChatGptTextFeed();
    const handoff: NonNullable<ChatGptTurnRuntime["handoff"]> = {};
    const observedCapabilityTokens = new Set<string>();
    const observeCapabilityRetirement = (
      turnToken: string,
      externalProgress: ChatGptExternalTurnProgress,
    ): void => {
      if (observedCapabilityTokens.has(turnToken)) return;
      observedCapabilityTokens.add(turnToken);
      void broker.waitForRetirement(turnToken).then(
        () => {
          const retirement = new Error("Codex Native retired the turn binding before its tool work completed");
          externalProgress.retire(retirement);
          if (!browserOwnerSettled && !browserAbort.signal.aborted) abortWithDiagnostic(browserAbort, "native_binding_retired", retirement, interruptionContext);
        },
        error => {
          const failure = new Error("ChatGPT could not observe Codex Native turn retirement", {
            cause: error,
          });
          externalProgress.retire(failure);
          if (!browserAbort.signal.aborted) abortWithDiagnostic(browserAbort, "native_retirement_failed", failure, { ...interruptionContext, error: diagnosticError(failure) });
        },
      );
    };
    const submission: NonNullable<ChatGptTurnRuntime["submission"]> = { phase: "prepared" };
    // A canonical compaction request is side-effect free and remains safe to rebuild after an
    // ambiguous browser send. Normal task prompts must never be replayed after Send activation.
    const submissionLifecycle = {
      // A repeated compaction leaves settlement as soon as its first message goes out.
      onSendActivated: () => {
        if (parsed._compactionRequest) compactionStages?.startGeneration();
        else submission.phase = "send_activated" as const;
      },
      onSubmitted: () => {
        if (!parsed._compactionRequest) submission.phase = "accepted";
        compactionStages?.startGeneration();
      },
      onResponseCompleted: () => compactionStages?.startSettlement(),
    };
    if (manualRequest) {
      if (!environment) throw new Error("ChatGPT Zero Risk requires a trusted Codex environment");
      if (!retainedLauncherDescriptor) throw new Error("ChatGPT Zero Risk requires the Launcher browser host");
      const token = deferred<string>();
      const externalProgress = new ChatGptExternalTurnProgress();
      const surfaceNonce = randomBytes(32).toString("base64url");
      const owner: LauncherManualTurnOwner = { traceId, helperPid: process.pid };
      let tokenSettled = false;
      let activeToken: string | undefined;
      let launcherStarted = false;
      let launcherEnded = false;
      let awaitingToolResults = false;
      const finishLauncher = async (status: LauncherManualTurnEnd["status"]): Promise<void> => {
        if (!launcherStarted || launcherEnded) return;
        await zeroRiskManualControl.end(retainedLauncherDescriptor, {
          ...owner,
          status,
          ...(status === "completed" && retainConversation ? { retain: true } : {}),
          ...(status === "completed" && retainConversation && awaitingToolResults ? { awaitingToolResults: true } : {}),
        });
        launcherEnded = true;
      };
      const runManual = async (queueTicket?: QueueTicket): Promise<string> => {
        hooks.onQueueDispatched?.();
        try {
          activeToken = await broker.registerHandoff(environment, { surfaceNonce, traceId, protocol: mcpHandoffProtocol,
            policy: { toolChoice: parsed.options.toolChoice, parallelToolCalls: parsed.options.parallelToolCalls } });
          observeCapabilityRetirement(activeToken, externalProgress);
          const compiled = compileChatGptWebPrompt(
            parsed,
            turnCapabilities,
            activeToken,
            { manualControl: true, toolBatchHandoff: true, handoffProtocol: mcpHandoffProtocol },
          );
          const resumeCompiled = resumeInput
            ? compileChatGptWebPrompt(
              resumeInput,
              turnCapabilities,
              activeToken,
              { manualControl: true, toolBatchHandoff: true, handoffProtocol: mcpHandoffProtocol },
            )
            : undefined;
          for (const candidate of [compiled, resumeCompiled]) {
            if (!candidate) continue;
            if (candidate.contextFile) {
              throw new ChatGptWebAdapterError("ChatGPT Zero Risk does not support context-file browser transport", {
                status: 409,
                errorType: "invalid_request_error",
                code: "manual_context_file_unsupported",
                retryable: false,
              });
            }
          }
          tokenSettled = true;
          token.resolve(activeToken);
          if (!parsed._compactionRequest) {
            trace.push({
              kind: "commentary",
              text: "> **Action required in Zero Risk**\n>\n> Open the launcher, copy and paste the prompt into ChatGPT, add any images yourself because Zero Risk cannot transfer them, select the `Codex Zero Risk` plugin and the model you want, send the prompt, then confirm it was sent in the launcher.",
            });
          }
          await zeroRiskManualControl.start(retainedLauncherDescriptor, {
            ...owner,
            prompt: compiled.text,
            ...(resumeCompiled ? { resumePrompt: resumeCompiled.text } : {}),
            ...(conversationKey ? { conversationKey } : {}),
            ...(parsed._compactionRequest ? { compaction: true as const } : {}),
          });
          launcherStarted = true;
          if (queueTicket) await queueRequest(retainedLauncherDescriptor, "phase", { ...queueTicket, phase: "waiting-user" });
          await zeroRiskManualControl.waitSent(retainedLauncherDescriptor, owner, {
            abortSignal: browserAbort.signal,
          });
          await broker.confirmSafeTurnSent(activeToken, surfaceNonce);
          submission.phase = "accepted";
          compactionStages?.startGeneration();
          if (!parsed._compactionRequest) trace.push({
            kind: "commentary",
            text: "> **Waiting for ChatGPT**\n>\n> The prompt is marked `Sent`. Waiting for `Codex Zero Risk` to bind this turn through the selected ChatGPT connector.",
          });
          const terminalAbort = new AbortController();
          const abortTerminal = () => terminalAbort.abort();
          browserAbort.signal.addEventListener("abort", abortTerminal, { once: true });
          const terminalFailure = zeroRiskManualControl.waitTerminal(
            retainedLauncherDescriptor,
            owner,
            { abortSignal: terminalAbort.signal },
          ).then(observed => Promise.reject(safeManualTerminalError(observed.status)))
            .catch(error => terminalAbort.signal.aborted
              ? new Promise<never>(() => {})
              : Promise.reject(error));
          let answer: string;
          try {
            await Promise.race([
              broker.waitForSafeStart(activeToken, browserAbort.signal),
              terminalFailure,
            ]);
            await zeroRiskManualControl.markStarted(retainedLauncherDescriptor, owner);
            if (queueTicket) await queueRequest(retainedLauncherDescriptor, "phase", { ...queueTicket, phase: "running" });
            if (!parsed._compactionRequest) trace.push({
              kind: "commentary",
              text: "> **Zero Risk connected**\n>\n> `Codex Zero Risk` is connected. ChatGPT is now working through the native Codex harness; progress remains visible in the launcher.",
            });
            const intent = await Promise.race([
              broker.waitForHandoffIntent(activeToken, browserAbort.signal),
              terminalFailure,
            ]);
            compactionStages?.startSettlement();
            awaitingToolResults = intent.kind === "tools";
            if (queueTicket) await queueRequest(retainedLauncherDescriptor, "phase", { ...queueTicket, phase: "waiting-user" });
            await zeroRiskManualControl.waitFinished(retainedLauncherDescriptor, owner, browserAbort.signal);
            const completionWait = new CompletionFenceWait();
            for (;;) {
              const fence = await broker.beginCompletionFence(activeToken);
              completionWait.observe(fence, Date.now(), 10_000);
              if ((fence.state === "ready" || fence.state === "already_committed")
                && (await broker.commitCompletionFence(activeToken, fence.revision)).state === "committed") break;
              await waitDelay(100, undefined, { signal: browserAbort.signal });
            }
            await finishLauncher("completed");
            handoff.result = await broker.deliverHandoff(activeToken);
            answer = intent.kind === "final" ? intent.answer : "";
          } finally {
            terminalAbort.abort();
            browserAbort.signal.removeEventListener("abort", abortTerminal);
          }
          text.push(answer);
          await finishLauncher("completed");
          return answer;
        } catch (error) {
          const normalized = safeManualAdapterError(error);
          // Capture the causal state before our own cleanup revokes the broker capability. The
          // retirement observer also aborts browserAbort, but that self-induced abort must not turn
          // an ordinary launcher/runtime failure into a user cancellation.
          const externallyAborted = browserAbort.signal.aborted;
          if (activeToken) await Promise.resolve(broker.revoke(activeToken, normalized)).catch(() => {});
          try {
            await finishLauncher(externallyAborted ? "aborted" : "failed");
          } catch (controlError) {
            console.error(
              `[chatgpt-web] failed to release Zero Risk launcher turn: ${controlError instanceof Error ? controlError.message : String(controlError)}`,
            );
          }
          throw normalized;
        }
      };
      const queuedManual = scheduling ? withQueuedRequest({ descriptorPath: retainedLauncherDescriptor, job: scheduling,
        traceId, signal: browserAbort.signal,
        execute: async (ticket, signal) => {
          const stop = () => abortWithDiagnostic(browserAbort, "adapter_signal_forwarded", signal.reason, interruptionContext);
          signal.addEventListener("abort", stop, { once: true });
          try { signal.throwIfAborted(); return await runManual(ticket); }
          finally { signal.removeEventListener("abort", stop); }
        },
      }) : runManual();
      const browserTurn = cancellableBrowserTurn(trackBrowserOwner(finalizeBrowserReply(queuedManual)), browserAbort, compactionStages);
      void browserTurn.browser.catch(error => {
        if (tokenSettled) return;
        tokenSettled = true;
        token.reject(error instanceof Error ? error : new Error(String(error)));
      });
      return {
        mode: "tools",
        handoff,
        token: token.promise,
        externalProgress,
        browser: browserTurn.browser,
        physicalSettlement: browserTurn.physicalSettlement,
        trace,
        text,
        usageInput: parsed,
        manualControl: { surfaceNonce },
        ...(conversationKey ? { conversationKey } : {}),
        ...(releaseRetainedConversation ? { releaseRetainedConversation, releaseRetainedTurn } : {}),
        retireCapability: async () => {
          if (activeToken) await broker.revoke(activeToken);
        },
        submission,
        cancel: (reason?: Error) => {
          browserTurn.cancel(reason);
          if (activeToken) {
            void Promise.resolve(broker.revoke(activeToken, reason)).catch(error => {
              console.error(`[chatgpt-web] failed to revoke cancelled Zero Risk request: ${error instanceof Error ? error.message : String(error)}`);
            });
          }
        },
      };
    }
    if (!mode.localTools) {
      const nativeDelivery = new NativeQueueDelivery();
      const resyncEnabled = mode.nativeTools && !parsed._compactionRequest;
      const canCall = mode.nativeTools && nativeCallsAvailable(parsed);
      const language = provider.chatgptWeb?.uiLanguage ?? "en";
      let resyncAttempted = false;
      let resyncId = randomBytes(24).toString("hex");
      // Whether the last prepared prompt exceeded one browser message (staged or attached as a file).
      let preparedBeyondMessage = false;
      const prepareWith = async (input: CodexParsedRequest) => {
        const compiled = compileChatGptWebPrompt(input, turnCapabilities, undefined, {
          ...compileOptionsFor(input), ...(resyncEnabled ? { contextResyncId: resyncId } : {}),
        });
        preparedBeyondMessage = compiled.contextFile !== undefined || (compiled.stages?.length ?? 0) > (compiled.opening ? 1 : 0);
        recordSentPrompt(compiled);
        return { ...compiled, release: () => {} };
      };
      // Resending a complete context that the model could not read cannot help. A context beyond one
      // message needs Codex compaction; a smaller one is reported as a failed resynchronization.
      const unreadableContextError = () => preparedBeyondMessage
        ? contextResyncOverflowError(language) : contextResyncError("context_resync_failed", language);
      const runBrowser = async (): Promise<string> => {
        for (;;) {
          browserAbort.signal.throwIfAborted();
          // Native replies stay private until classification. A rejected control response must
          // neither enter the final text feed nor become a retained canonical baseline.
          let attemptText = "";
          let attemptReused: boolean | undefined;
          const answer = await worker.run({
            ...(mode.nativeTools ? { nativeToolDefinitions: canCall ? parsed.context.tools : [] } : {}),
            ...(canCall ? {
              replyConfirmation: { ...(resyncEnabled ? { contextResyncId: resyncId } : {}) },
            } : {}),
            ...(resyncEnabled ? { textDelivery: "buffered" } : {}),
            uiLanguage: language,
            traceId,
            scheduling: resyncAttempted ? { ...scheduling,
              // Independent of generic retries: the durable receipt also blocks a replay after restart.
              id: createHash("sha256").update(`${executionNamespace}:${chatGptTurnRoundKey(parsed)}:context-resync`).digest("hex"),
            } : scheduling,
            ...preparationIdentity,
            ...(resyncAttempted ? { allowPreparationRecovery: false } : {}),
            onQueueDispatched: hooks.onQueueDispatched,
            modelId: parsed.modelId,
            reasoning: parsed.options.reasoning,
            usagePurpose: parsed._compactionRequest ? "compaction" : parsed.context.messages.at(-1)?.role === "toolResult" ? "tool-result" : "task",
            ...(parsed._chatgptModelFamily ? { modelFamily: parsed._chatgptModelFamily } : {}),
            capabilities: turnCapabilities,
            prepare: () => prepareWith(parsed),
            ...(savedChat ? { savedChat } : {}),
            ...(!resyncAttempted && resumeInput ? { prepareResume: () => prepareWith(resumeInput) } : {}),
            ...(retainConversation ? { retainConversation: true, conversationKey } : {}),
            abortSignal: browserAbort.signal,
            ...(parsed._compactionRequest ? { compaction: true } : {}),
            ...submissionLifecycle,
            onPreparedSelected: reused => { attemptReused = reused; },
            onReasoningSummary: (text, continuation) => trace.push({ kind: "reasoning", text, ...(continuation ? { continuation: true } : {}) }),
            onCommentary: (text, continuation) => trace.push({ kind: "commentary", text, ...(continuation ? { continuation: true } : {}) }),
            onTextDelta: delta => { if (resyncEnabled) attemptText += delta; else text.push(delta); },
          });
          // worker.run includes browser end/release and queue settlement, not only model output.
          browserAbort.signal.throwIfAborted();
          if (resyncEnabled) {
            if (attemptText !== answer) throw new Error("ChatGPT browser Markdown stream did not reproduce the completed answer");
            let reason;
            try { reason = parseContextResyncReply(answer, resyncId, language); }
            catch (error) { await releaseRetainedConversation?.(); throw error; }
            if (reason) {
              await releaseRetainedConversation?.();
              if (replyRecovery({ kind: "resync", attempted: resyncAttempted, reused: attemptReused }, browserAbort.signal) !== "allow") {
                if (resyncAttempted) throw unreadableContextError();
                // A new conversation already received the complete current context. Sending the
                // same context to another new conversation cannot supply what the model lacked.
                diagnosticEvent("info", "browser.context_resync", { traceId, reason, attempt: 0, outcome: "not_repeated" });
                throw unreadableContextError();
              }
              resyncAttempted = true;
              diagnosticEvent("info", "browser.context_resync", { traceId, reason, attempt: 1 });
              trace.push({ kind: "commentary", text: contextResyncProgress(language) });
              if (conversationKey) conversationKey = createHash("sha256")
                .update(`${conversationKey}:${chatGptTurnRoundKey(parsed)}:context-resync`).digest("hex");
              resyncId = randomBytes(24).toString("hex");
              submission.phase = "prepared";
              continue;
            }
            const decision = classifyNativeReply(parsed, answer);
            if (decision.reply.issues.length) {
              // Rejected decisions cannot enter the next retained conversation prefix.
              await releaseRetainedConversation?.();
              if (resyncAttempted) throw contextResyncError("context_resync_failed", language);
            }
            pendingNativeReplies.set(nativeDelivery, { answer, contractId: nativeContractId(parsed), decision });
            text.push(answer);
            if (decision.reply.issues.length) return answer;
          }
          return finalizeBrowserReply(Promise.resolve(answer), () => attemptReused);
        }
      };
      const browserTurn = cancellableBrowserTurn(nativeDelivery.run(runBrowser).catch(async error => {
        if (error instanceof ChatGptIncompleteResponse) throw error;
        if (!resyncAttempted || browserAbort.signal.aborted
          || (error instanceof ChatGptWebAdapterError && ["client_cancelled", "queue_cancelled", "context_resync_invalid", "context_resync_failed"].includes(error.code))) throw error;
        await releaseRetainedConversation?.();
        // A complete resend beyond what the transport carries is resolved by Codex compaction.
        if (error instanceof ChatGptWebAdapterError && error.code === "context_length_exceeded") throw error;
        throw contextResyncError("context_resync_failed", language, error);
      }), browserAbort, compactionStages);
      const runtime: ChatGptTurnRuntime = {
        mode: "read-only",
        browser: browserTurn.browser,
        physicalSettlement: browserTurn.physicalSettlement,
        trace,
        text,
        usageInput: parsed,
        submission,
        get conversationKey() { return conversationKey; },
        get conversationInputTokens() { return conversationInputTokens; },
        get contextResyncAttempted() { return resyncAttempted; },
        get contextResyncProgress() { return resyncAttempted ? contextResyncProgress(language) : undefined; },
        ...(releaseRetainedConversation ? { releaseRetainedConversation, releaseRetainedTurn } : {}),
        cancel: browserTurn.cancel,
      };
      if (mode.nativeTools && !parsed._compactionRequest) nativeQueueDeliveries.set(runtime, nativeDelivery);
      return runtime;
    }
    if (!environment) throw new Error("Tool-capable ChatGPT web mode requires a trusted Codex environment");
    const token = deferred<string>();
    const externalProgress = new ChatGptExternalTurnProgress();
    let tokenSettled = false;
    let activeToken: string | undefined;
    const prepareWith = async (input: CodexParsedRequest) => {
      const turnToken = activeToken ?? await broker.registerHandoff(environment, {
        protocol: mcpHandoffProtocol,
        allowBrowserReply: true,
        ttlMs: timeoutMs === undefined ? undefined : timeoutMs + 60_000, traceId,
        policy: { toolChoice: parsed.options.toolChoice, parallelToolCalls: parsed.options.parallelToolCalls },
      });
      activeToken = turnToken;
      try {
        const compiled = compileChatGptWebPrompt(
          input,
          turnCapabilities,
          turnToken,
          compileOptionsFor(input),
        );
        // Publish only after preparation succeeds: otherwise its failure revokes the token
        // before the response observer uses it and masks the cause as an expired capability.
        observeCapabilityRetirement(turnToken, externalProgress);
        if (!tokenSettled) {
          tokenSettled = true;
          token.resolve(turnToken);
        }
        recordSentPrompt(compiled);
        return { ...compiled, release: () => {} };
      } catch (error) {
        await broker.revoke(turnToken);
        activeToken = undefined;
        throw error;
      }
    };
    let preparedReused: boolean | undefined;
    const browserTurn = cancellableBrowserTurn(trackBrowserOwner(finalizeBrowserReply(worker.run({
      traceId,
      scheduling,
      ...preparationIdentity,
      onQueueDispatched: hooks.onQueueDispatched,
      modelId: parsed.modelId,
      reasoning: parsed.options.reasoning,
        usagePurpose: parsed._compactionRequest ? "compaction" : parsed.context.messages.at(-1)?.role === "toolResult" ? "tool-result" : "task",
      ...(parsed._chatgptModelFamily ? { modelFamily: parsed._chatgptModelFamily } : {}),
      capabilities: turnCapabilities,
      prepare: () => prepareWith(parsed),
      ...(savedChat ? { savedChat } : {}),
      ...(resumeInput ? { prepareResume: () => prepareWith(resumeInput) } : {}),
      ...(retainConversation ? { retainConversation: true, conversationKey } : {}),
      abortSignal: browserAbort.signal,
      ...(parsed._compactionRequest ? { compaction: true } : {}),
      ...submissionLifecycle,
      onPreparedSelected: reused => { preparedReused = reused; },
      onReasoningSummary: (text, continuation) => trace.push({ kind: "reasoning", text, ...(continuation ? { continuation: true } : {}) }),
      onCommentary: (text, continuation) => trace.push({ kind: "commentary", text, ...(continuation ? { continuation: true } : {}) }),
      onTextDelta: delta => text.push(delta),
      uiLanguage: provider.chatgptWeb?.uiLanguage ?? "en",
      externalProgress,
      completionFence: {
        begin: async () => broker.beginCompletionFence(await token.promise),
        reserveTextContinuation: async (revision, attempt) => broker.reserveTextContinuation
          ? broker.reserveTextContinuation(await token.promise, revision, attempt) : { state: "denied", reason: "unsupported" },
        commit: async (revision, browserReply, reservationId) => broker.commitCompletionFence(await token.promise, revision, browserReply, reservationId),
      },
      authorizeMcpRecovery: async () => {
        // The worker calls this only after physical cleanup. Our deliberate retirement must
        // not be mistaken for an external cancellation before the queue records its failure.
        browserOwnerSettled = true;
        return !!activeToken && !!await broker.retireUnreceivedHandoff?.(activeToken);
      },
      mcpRemoteVerified: async () => {
        if (!activeToken) return false;
        const state = await broker.beginCompletionFence(activeToken);
        return "revision" in state && state.revision > 0;
      },
    }).then(async answer => {
      // worker.run resolves after owned browser cleanup (including the queue receipt).
      handoff.result = await broker.deliverHandoff(await token.promise);
      return answer;
    }), () => preparedReused)), browserAbort, compactionStages);
    void browserTurn.browser.catch(error => {
      if (!tokenSettled) {
        tokenSettled = true;
        token.reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
    return {
      mode: "tools",
      handoff,
      token: token.promise,
      externalProgress,
      browser: browserTurn.browser,
      physicalSettlement: browserTurn.physicalSettlement,
      trace,
      text,
      usageInput: parsed,
      get conversationInputTokens() { return conversationInputTokens; },
      ...(conversationKey ? { conversationKey } : {}),
      ...(releaseRetainedConversation ? { releaseRetainedConversation, releaseRetainedTurn } : {}),
      retireCapability: async () => {
        if (activeToken) await broker.revoke(activeToken);
      },
      submission,
      cancel: (reason?: Error) => {
        browserTurn.cancel(reason);
        if (activeToken) {
          void Promise.resolve(broker.revoke(activeToken, reason)).catch(error => {
            console.error(`[chatgpt-web] failed to revoke cancelled turn token: ${error instanceof Error ? error.message : String(error)}`);
          });
        }
      },
    };
  };

  return {
    name: "chatgpt-web",
    async runTurn(parsed, incoming, emit) {
      const runChatGptWebTurn = async (): Promise<void> => {
        const manualRequest = isChatGptWebZeroRiskBackendModel(parsed.modelId);
        if (manualRequest !== manualInteraction) {
          emit({
            type: "error",
            message: manualInteraction
              ? "ChatGPT Zero Risk requires the Zero Risk Web model route."
              : "The Zero Risk Web model route is unavailable while automatic browser interaction is enabled.",
            status: 409,
            errorType: "invalid_request_error",
            code: "browser_interaction_mode_mismatch",
            retryable: false,
          });
          return;
        }
        const turnCapabilities = parsed._compactionRequest && !manualRequest
          ? { ...configuredCapabilities, localToolsEnabled: false, nativeToolsEnabled: false }
          : configuredCapabilities;
        const mode = manualRequest
          ? { localTools: true, nativeTools: false }
          : resolveChatGptWebModelMode(parsed.modelId, parsed.options.reasoning, turnCapabilities);
        const structuredOutputValidator = parsed._compactionRequest
          ? undefined
          : createChatGptStructuredOutputValidator(parsed.options.outputFormat);
        const bufferStructuredOutput = structuredOutputValidator !== undefined;
        // Native-tools turns keep the read-only browser shape but must never stream raw reply text:
        // codex_tool_calls block bodies reach Codex only as validated function_call items after the
        // browser outcome settles.
        const nativeToolsTurn = !manualRequest && mode.nativeTools && !parsed._compactionRequest;
        const retryKey = `${executionNamespace}:${chatGptTurnRetryKey(parsed)}`;
        const exhaustedRetry = chatGptWebTurnRetryPolicy.exhaustedError(retryKey);
        if (exhaustedRetry) {
          emit({
            type: "error",
            message: exhaustedRetry.message,
            status: exhaustedRetry.status,
            errorType: exhaustedRetry.errorType,
            code: exhaustedRetry.code,
            retryable: false,
          });
          return;
        }
        let environment: ReturnType<typeof extractChatGptTurnEnvironment> | undefined;
        if (mode.localTools) {
          try {
            environment = environmentStore.resolve(parsed);
          } catch (error) {
            const identity = extractChatGptTurnIdentity(parsed);
            console.warn(
              `[chatgpt-web] trusted environment unavailable (thread_id=${identity.threadId ? "present" : "missing"}, turn_id=${identity.turnId ? "present" : "missing"}, previous_response_id=${parsed.previousResponseId ?? "none"}, replay_prefix_items=${parsed._replayPrefixLen ?? 0}, context_messages=${parsed.context.messages.length})`,
            );
            throw error;
          }
        }
        if (parsed._compactionRequest) {
          const structuredCompactionRequired = parsed.modelId !== CHATGPT_WEB_LUNA_MODEL_ID
            && configuredCapabilities.localToolsEnabled;
          if (structuredCompactionRequired
            && (!retainedLauncherDescriptor || (!manualRequest && !structuredBroker))) {
            emit({
              type: "error",
              message: manualRequest
                ? "Zero Risk could not resume the active ChatGPT conversation for context handoff. Retry the task from the Launcher."
                : "ChatGPT could not resume the active conversation for context handoff. Retry the task.",
              status: 409,
              errorType: "invalid_request_error",
              code: "compaction_control_unavailable",
              retryable: false,
            });
            return;
          }
          if (structuredCompactionRequired) {
            const compactionExecutionKey = `${executionNamespace}:${chatGptTurnExecutionKey(parsed)}`;
            const compactedSourceExecutionKey = `${executionNamespace}:${chatGptCompactionSourceExecutionKey(parsed)}`;
            const handoffTraceId = createHash("sha256")
              .update(`${compactionExecutionKey}:handoff`)
              .digest("hex")
              .slice(0, 12);
            const compactionTraceId = createHash("sha256")
              .update(compactionExecutionKey)
              .digest("hex")
              .slice(0, 12);
            const freshCompactionTraceId = `${handoffTraceId}_${freshConversationPerTurn ? "fresh" : "fallback"}`;
            const compactionNativeIdentity = extractChatGptTurnIdentity(parsed);
            let sharedSummary = existingStructuredCompactionRun(compactionExecutionKey);
            if (!sharedSummary) {
              if (compactionNativeIdentity.threadId) await withAbort(nativeSubagentLifecycle.beforeAdmission(
                getCodexHome(), compactionNativeIdentity.threadId,
              ), incoming.abortSignal);
              sharedSummary = runStructuredCompactionOnce(
                compactionExecutionKey,
                {
                  ownerKey: `${executionNamespace}:${chatGptThreadOwnershipKey(parsed)}`,
                  traceIds: [
                    compactionTraceId,
                    handoffTraceId,
                    freshCompactionTraceId,
                  ],
                  ...(compactionNativeIdentity.threadId
                    ? { nativeThreadId: compactionNativeIdentity.threadId }
                    : {}),
                  ...(compactionNativeIdentity.turnId
                    ? { nativeTurnId: compactionNativeIdentity.turnId }
                    : {}),
                },
                async (operatorSignal, retainOwnershipUntil) => {
                  const operationSignal = operatorSignal;
                  const sourceConversationKey = chatGptConversationKey(parsed, executionNamespace);
                  const runFreshCompaction = async (reason: string): Promise<string> => {
                    if (freshConversationPerTurn) console.info("[chatgpt-web] compaction uses configured fresh conversation mode");
                    else diagnosticEvent("warning", "browser.compaction_fallback", { reason, outcome: "fallback" });
                    const fallbackRuntime = startRuntime(
                      parsed,
                      manualRequest ? environment : undefined,
                      freshCompactionTraceId,
                      turnCapabilities,
                    );
                    retainOwnershipUntil(fallbackRuntime.physicalSettlement);
                    try {
                      const rawSummary = await withAbort(fallbackRuntime.browser, operationSignal);
                      await withAbort(fallbackRuntime.physicalSettlement, operationSignal);
                      return canonicalizeCompactionHandoff(parsed, rawSummary);
                    } catch (error) {
                      fallbackRuntime.cancel(error instanceof Error ? error : new Error(String(error)));
                      // The shared owner retains physical settlement independently of this error.
                      // Neither a timeout nor operator cancellation can open a competing trace.
                      throw error;
                    }
                  };
                  let source: ChatGptTurnSession | undefined;
                  let preserveFinalResponse = false;
                  try {
                    if (freshConversationPerTurn) {
                      // Full native history is the compaction input. Release an unfinished
                      // browser/tool owner before rebuilding it, but keep a committed final
                      // replayable if it won the native compaction race.
                      const previous = chatGptTurnSessions.find(compactedSourceExecutionKey);
                      const settlement = previous?.settledOutcome()?.type === "final"
                        ? previous.physicalSettlement
                        : chatGptTurnSessions.retireAndWait(compactedSourceExecutionKey).then(() => {});
                      retainOwnershipUntil(settlement);
                      await withCompactionOwnerRelease(signal => withAbort(settlement, signal), operationSignal);
                      return await runFreshCompaction("configured_fresh_conversation");
                    }
                    // The previous compaction may already have detached the retained head while
                    // its browser/helper is still unwinding. Do not inspect that old epoch or
                    // decide to open a fresh fallback until physical release has completed.
                    if (sourceConversationKey) {
                      const retirement = chatGptTurnSessions.waitForConversationRetirement(sourceConversationKey);
                      retainOwnershipUntil(retirement.then(() => {}));
                      await withCompactionOwnerRelease(signal => withAbort(retirement, signal), operationSignal);
                    }
                    source = sourceConversationKey
                      ? chatGptTurnSessions.findConversationHead(sourceConversationKey)
                      : undefined;
                    preserveFinalResponse = !source?.isActive()
                      && source?.settledOutcome()?.type === "final";
                    const retainedKey = source?.conversationKey();
                    if (!source || !retainedKey) {
                      return await runFreshCompaction("source_unavailable_before_handoff");
                    }
                    retainOwnershipUntil(source.physicalSettlement);
                    if (source.runtime.handoff) {
                      // A staged MCP round cannot receive a synchronous tool-result instruction.
                      // Settle and retire its physical owner before a separately queued checkpoint.
                      const retirement = (async () => {
                        await source!.physicalSettlement;
                        preserveFinalResponse = source!.runtime.handoff!.result?.terminal.kind === "final";
                        await (preserveFinalResponse
                          ? chatGptTurnSessions.retireConversationPreservingFinalResponse(retainedKey, source!, compactedSourceExecutionKey)
                          : chatGptTurnSessions.retireConversationAndWait(retainedKey));
                      })();
                      retainOwnershipUntil(retirement.then(() => {}));
                      await withCompactionOwnerRelease(signal => withAbort(retirement, signal), operationSignal);
                      return await runFreshCompaction("mcp_round_checkpoint");
                    }
                    let rawSummary: string;
                    if (manualRequest && source.isActive() && source.runtime.mode === "tools") {
                      const zeroRiskSummary = await settleActiveZeroRiskCompactionSource(
                        parsed,
                        source,
                        broker,
                        operationSignal,
                      );
                      if (zeroRiskSummary === undefined) {
                        preserveFinalResponse = true;
                        rawSummary = await runFreshCompaction("zero_risk_source_had_no_compaction_boundary");
                      } else {
                        rawSummary = zeroRiskSummary;
                      }
                    } else if (manualRequest) {
                      if (source.isActive()) {
                        await withCompactionOwnerRelease(async signal => {
                          const outcome = await withAbort(source!.browserOutcome, signal);
                          if (outcome.type === "error") throw outcome.error;
                          await withAbort(source!.physicalSettlement, signal);
                        }, operationSignal);
                        preserveFinalResponse = true;
                      }
                      rawSummary = await runFreshCompaction("zero_risk_source_already_completed");
                    } else if (source.isActive() && source.runtime.mode === "tools") {
                      const settlement = await settleActiveCompactionSource(
                        parsed,
                        source,
                        structuredBroker!,
                        operationSignal,
                      );
                      preserveFinalResponse = !settlement.compactionInstructionDelivered;
                      rawSummary = await requestRetainedCompactionHandoff(
                        worker,
                        parsed,
                        source,
                        structuredBroker!,
                        configuredCapabilities,
                        handoffTraceId,
                        operationSignal,
                        retainOwnershipUntil,
                      );
                    } else {
                      if (source.isActive()) {
                        await withCompactionOwnerRelease(async signal => {
                          const outcome = await withAbort(source!.browserOutcome, signal);
                          if (outcome.type === "error") throw outcome.error;
                          await withAbort(source!.physicalSettlement, signal);
                        }, operationSignal);
                        preserveFinalResponse = true;
                      }
                      rawSummary = await requestRetainedCompactionHandoff(
                        worker,
                        parsed,
                        source,
                        structuredBroker!,
                        configuredCapabilities,
                        handoffTraceId,
                        operationSignal,
                        retainOwnershipUntil,
                      );
                    }
                    const summary = canonicalizeCompactionHandoff(parsed, rawSummary);
                    const retirement = preserveFinalResponse
                      ? chatGptTurnSessions.retireConversationPreservingFinalResponse(
                        retainedKey,
                        source,
                        compactedSourceExecutionKey,
                      )
                      : chatGptTurnSessions.retireConversationAndWait(retainedKey);
                    retainOwnershipUntil(retirement.then(() => {}));
                    await withCompactionOwnerRelease(signal => withAbort(retirement, signal), operationSignal);
                    return summary;
                  } catch (error) {
                    const retainedKey = source?.conversationKey();
                    if (!retainedKey) throw error;
                    let handoffError = error instanceof Error ? error : new Error(String(error));
                    try {
                      // Operator cancellation ends the logical compaction, but cancel-all must not
                      // acknowledge until the retained browser/helper owner has physically retired.
                      const retirement = preserveFinalResponse
                        ? chatGptTurnSessions.retireConversationPreservingFinalResponse(
                          retainedKey,
                          source!,
                          compactedSourceExecutionKey,
                        )
                        : chatGptTurnSessions.retireConversationAndWait(retainedKey);
                      retainOwnershipUntil(retirement.then(() => {}));
                      await withCompactionOwnerRelease(signal => withAbort(retirement, signal), operationSignal);
                    } catch (retirementError) {
                      handoffError = new AggregateError(
                        [handoffError, retirementError instanceof Error ? retirementError : new Error(String(retirementError))],
                        "Structured compaction failed and its retained conversation could not be retired",
                      );
                    }
                    if (handoffError instanceof ChatGptWebAdapterError
                      && handoffError.code === "compaction_source_unavailable") {
                      return await runFreshCompaction("source_disappeared_before_handoff");
                    }
                    throw handoffError;
                  }
                },
              );
            }
            if (!manualRequest && configuredCapabilities.nativeToolsEnabled) {
              try { observeNativeSubagent(parsed); }
              catch (error) {
                if (compactionNativeIdentity.threadId && compactionNativeIdentity.turnId) cancelStructuredCompactionNativeTurn(
                  compactionNativeIdentity.threadId, compactionNativeIdentity.turnId,
                  error instanceof Error ? error : new Error("Native lifecycle registration failed"),
                );
                throw error;
              }
            }
            emit({ type: "heartbeat" });
            let summary: string;
            try {
              summary = await withAbort(sharedSummary, incoming.abortSignal);
            } catch (error) {
              if (incoming.abortSignal?.aborted
                && error instanceof DOMException
                && error.name === "AbortError") {
                // The observer detached; the shared exact compaction round continues and remains
                // available to a canonical reconnect without a second browser submission.
                throw error;
              }
              const handoffError = error instanceof Error ? error : new Error(String(error));
              console.error("[chatgpt-web] structured context handoff failed:", handoffError);
              const upstreamError = handoffError instanceof ChatGptWebAdapterError ? handoffError : undefined;
              emit({
                type: "error",
                message: upstreamError?.message ?? "ChatGPT did not complete the context handoff. Retry the task.",
                status: upstreamError?.status ?? 409,
                errorType: upstreamError?.errorType ?? "invalid_request_error",
                code: upstreamError?.code ?? "compaction_handoff_failed",
                // Compaction retry remains an explicit operator decision even when its source
                // failure was retryable; preserve the cause without opening a new retry loop.
                retryable: false,
              });
              return;
            }
            emit({ type: "text_delta", text: summary, phase: "final_answer" });
            emitBrowserCompletion(
              { type: "final", answer: summary },
              estimateChatGptWebUsage(parsed, { answer: summary, reasoning: [] }, turnCapabilities, experimentalContextFiles, experimentalSkillAttachments, mode.localTools ? mcpHandoffProtocol : undefined),
              emit,
            );
            chatGptWebTurnRetryPolicy.clear(retryKey);
            return;
          }
          const responseExecutionKey = `${executionNamespace}:${chatGptCompactionSourceExecutionKey(parsed)}`;
          await withCompactionOwnerRelease(
            signal => chatGptTurnSessions.retireAndWait(responseExecutionKey, signal),
            incoming.abortSignal,
          );
        }
        let nativeRoundKey = nativeToolsTurn || mode.localTools ? chatGptTurnRoundKey(parsed) : undefined;
        if (nativeToolsTurn) {
          const replay = contextResyncReplayCandidate(parsed);
          if (replay) {
            const priorRound = chatGptTurnRoundKey(replay.parsed);
            const prior = chatGptTurnSessions.find(`${executionNamespace}:${priorRound}`);
            // Only an existing owner that actually emitted this progress may accept the alias.
            // All source fields, tools, controls and native identity must otherwise match exactly.
            if (prior?.runtime.contextResyncAttempted && prior.runtime.contextResyncProgress === replay.progress) nativeRoundKey = priorRound;
          }
        }
        // Native Tools and MCP rounds are per request: Codex resends the full history every round
        // (store:false), so each roundKey (input hash) owns its own response journal. Keying the
        // session by thread+turn alone would replay round 1's settled reply to round 2 — the
        // model would re-issue the same call forever. The browser conversation is separately
        // retained across those rounds by conversationKey. Browser-only mode keeps the thread+turn
        // session because it has no native tool-result rounds.
        const executionKey = nativeRoundKey !== undefined
          ? `${executionNamespace}:${nativeRoundKey}`
          : `${executionNamespace}:${chatGptTurnExecutionKey(parsed)}`;
        const ownerKey = `${executionNamespace}:${chatGptThreadOwnershipKey(parsed)}`;
        const nativeIdentity = extractChatGptTurnIdentity(parsed);
        const nativeTurnId = nativeIdentity.turnId;
        if (!nativeTurnId) throw new Error("ChatGPT web requires native Codex turn_id metadata for browser ownership");
        const abortedTurnIds = manualRequest ? new Set(priorChatGptAbortedTurnIds(parsed)) : undefined;
        if (abortedTurnIds?.size) {
          chatGptTurnSessions.retireAbortedOwnerTurns(ownerKey, abortedTurnIds, executionKey);
        }
        const traceId = chatGptWebTraceId(provider, parsed);
        // A different key retires the owner's previous page before this round starts.
        const nextConversationKey = retainedConversationKey(parsed, mode);
        const nativeToolCallCorrection = nativeToolsTurn
          ? nativeToolCorrections.peek(retryKey)
          : undefined;
        const preservedFinal = chatGptTurnSessions.find(`${executionNamespace}:${chatGptTurnExecutionKey(parsed)}`);
        const lifecycleHome = getCodexHome();
        const lifecycleLineage = !manualRequest && configuredCapabilities.nativeToolsEnabled
          ? extractChatGptThreadSpawnLineage(parsed) : undefined;
        const committedReplay = preservedFinal?.runtime.handoff?.result?.terminal.kind === "final"
          || chatGptTurnSessions.find(executionKey)?.settledOutcome()?.type === "final";
        if (lifecycleLineage && !committedReplay) nativeSubagentLifecycle.assertCapacity(lifecycleHome, lifecycleLineage.threadId, nativeTurnId);
        if (nativeIdentity.threadId && !committedReplay) {
          await withAbort(nativeSubagentLifecycle.beforeAdmission(lifecycleHome, nativeIdentity.threadId), incoming.abortSignal);
        }
        const session = (preservedFinal?.runtime.handoff?.result?.terminal.kind === "final" ? preservedFinal : undefined)
          ?? await chatGptTurnSessions.getOrCreateAfterOwnerRetirement(
          executionKey,
          ownerKey,
          () => startRuntime(parsed, environment, traceId, turnCapabilities, {
            ...(nativeToolCallCorrection !== undefined ? { nativeToolCallCorrection } : {}),
          }),
          traceId,
          incoming.abortSignal,
          nativeTurnId,
          nativeIdentity.threadId,
          chatGptInstructionLineage(parsed),
          mode.localTools || mode.nativeTools ? { key: nextConversationKey } : undefined,
        );
        if (lifecycleLineage && !committedReplay) {
          try { observeNativeSubagent(parsed); }
          catch (error) { session.cancel(error instanceof Error ? error : new Error("Native lifecycle registration failed")); throw error; }
        }
        const roundKey = nativeRoundKey ?? chatGptTurnRoundKey(parsed);
        const roundUsage = (evidence: ChatGptWebRoundEvidence): CodexUsage => {
          const usage = estimateChatGptWebUsage(parsed, evidence, turnCapabilities, experimentalContextFiles,
            experimentalSkillAttachments, mode.localTools ? mcpHandoffProtocol : undefined);
          // At delivery the shared page already includes this answer and may have advanced again.
          const input = session.runtime.conversationInputTokens;
          if (input === undefined || input <= usage.inputTokens || parsed.modelId !== CHATGPT_WEB_MODEL_ID
            || turnCapabilities.contextBudget !== "web" || turnCapabilities.experimentalContextTripleBudget === true) return usage;
          return { ...usage, inputTokens: input, totalTokens: input + usage.outputTokens };
        };
        const publicTextEvidence = new ChatGptPublicTextEvidence(traceId, roundKey);
        const deliverRoundEvents = (events: readonly AdapterEvent[]): void => {
          const journal = session.roundEvents(roundKey).slice(-events.length);
          for (const [index, event] of events.entries()) {
            if (event.type !== "text_delta" || event.phase !== "commentary") { emit(event); continue; }
            const saved = journal[index];
            publicTextEvidence.record("journaled", {
              source: "adapter_commentary", expectedText: event.text,
              actualText: saved?.type === "text_delta" && saved.phase === "commentary" ? saved.text : "",
              transformation: "identity_v1",
            });
            try { emit(event); }
            catch (error) {
              publicTextEvidence.record("emitter_failed", { source: "adapter_commentary", fragmentText: event.text });
              throw error;
            }
            publicTextEvidence.record("emitter_returned", { source: "adapter_commentary", actualText: event.text });
          }
        };
        const emitRoundEvents = (events: readonly AdapterEvent[]): void => {
          // Journal the complete synchronous event batch before touching the HTTP observer. If the
          // observer disconnects midway through emission, an exact reconnect can replay the entire
          // canonical batch instead of losing the already-drained tail.
          session.appendRoundEvents(roundKey, events);
          deliverRoundEvents(events);
        };
        const emitRoundBatch = (
          produce: (buffer: (event: AdapterEvent) => void) => void,
        ): void => {
          const events: AdapterEvent[] = [];
          produce(event => events.push(event));
          emitRoundEvents(events);
        };
        const emitRoundEvent = (event: AdapterEvent): void => emitRoundEvents([event]);
        const emitHandoffReply = (reasoning: string[]): void => {
          const delivery = session.runtime.handoff?.result;
          if (!delivery) throw new Error("MCP Web round has not completed its physical handoff");
          if (delivery.terminal.kind === "tools") {
            validateToolCallBatch(parsed, delivery.requests);
            emitRoundBatch(buffer => emitToolBatch(delivery.requests,
              roundUsage({ reasoning, toolRequests: delivery.requests }), buffer));
          } else {
            validateToolCallBatch(parsed, []);
            const answer = delivery.terminal.answer;
            structuredOutputValidator?.(answer);
            emitRoundBatch(buffer => emitTextDeltas([answer], buffer));
            emitRoundBatch(buffer => emitBrowserCompletion({ type: "final", answer },
              roundUsage({ answer, reasoning }), buffer));
          }
          session.completeRound(roundKey);
          chatGptWebTurnRetryPolicy.clear(retryKey);
        };
        /**
         * Terminal emission for a native-tools reply. Runs only after the browser outcome fully
         * settled, so the raw stream never leaked block text: the reply is parsed against the tools
         * this Codex round actually declared and re-emitted as visible prose plus validated
         * function_call items, or a plain final answer. An unusable block fails the round
         * retryably with corrective feedback recorded for the next browser attempt.
         */
        const emitNativeReply = async (answer: string, reasoning: string[]): Promise<void> => {
          let deliveryState = "validating";
          let queueDeliveryState: NativeDeliveryState = "delivery_failed";
          let failureDetail: Record<string, unknown> = { category: "internal_error" };
          const queueDelivery = nativeQueueDeliveries.get(session.runtime);
          const retryAttempt = chatGptWebTurnRetryPolicy.attempt(retryKey);
          const contract = { version: "native_tool_calls_v1", sourceId: nativeContractId(parsed) };
          const deliveryDiagnostic = (outcome: "started" | "committed" | "returned" | "failed"): void =>
            diagnosticEvent(outcome === "failed" ? "warning" : "info", "browser.native_reply_delivery", {
              traceId: session.traceId, roundRef: diagnosticReference(roundKey), deliveryState, outcome,
              ...queueDelivery?.context(), retryAttempt, contract,
              chars: answer.length, observerAborted: incoming.abortSignal?.aborted === true,
              clientAcknowledged: false,
              ...(outcome === "failed" ? { failure: failureDetail } : {}),
            });
          deliveryDiagnostic("started");
          try {
            const commitReply = (events: AdapterEvent[]): void => {
              // Commit prose, tool identities/arguments and terminal as one validated reply before
              // invoking the observer. A disconnect on the first prose event must not leave a
              // partial journal that reparses the answer and appends duplicate prose on reconnect.
              session.appendRoundEvents(roundKey, events);
              session.completeRound(roundKey);
              session.setFinalEvents(session.roundEvents(roundKey));
              deliveryState = "journaled";
              deliveryDiagnostic("committed");
              publicTextEvidence.record("projected", {
                source: "native_reply", sourceText: answer, expectedText: parsedReply.visibleText,
                actualText: events.filter(event => event.type === "text_delta").map(event => event.text).join(""),
                transformation: "native_tool_blocks_v1", complete: true,
              });
              chatGptWebTurnRetryPolicy.clear(retryKey);
              nativeToolCorrections.clear(retryKey);
              deliveryState = "emitting";
              failureDetail = { category: "observer_write" };
              queueDeliveryState = "write_failed";
              deliverRoundEvents(events);
              deliveryState = "emitter_returned";
              queueDeliveryState = "response_written";
              deliveryDiagnostic("returned");
            };
            const pending = queueDelivery && pendingNativeReplies.get(queueDelivery);
            if (queueDelivery) pendingNativeReplies.delete(queueDelivery);
            const { reply: parsedReply, requests } = pending?.answer === answer && pending.contractId === contract.sourceId
              ? pending.decision : classifyNativeReply(parsed, answer);
            if (requests.length > 0 && parsedReply.issues.length === 0) {
              if (parsedReply.namespaceCompletions > 0) diagnosticEvent("info", "browser.native_tool_namespace_completed", {
                traceId: session.traceId, count: parsedReply.namespaceCompletions, contract,
              });
              const events: AdapterEvent[] = [];
              if (parsedReply.visibleText.length > 0) {
                events.push({ type: "text_delta", text: parsedReply.visibleText, phase: "commentary" });
              }
              emitToolBatch(
                requests,
                roundUsage({ reasoning, toolRequests: requests }),
                event => events.push(event),
              );
              commitReply(events);
              return;
            }
            if (parsedReply.issues.length > 0) {
              failureDetail = { category: "native_tool_contract", ...nativeToolCallIssueDiagnostics(parsedReply.issues) };
              queueDeliveryState = "validation_failed";
              if (session.runtime.contextResyncAttempted) throw contextResyncError("context_resync_failed", provider.chatgptWeb?.uiLanguage);
              nativeToolCorrections.record(retryKey, answer, parsedReply.issues);
              throw new ChatGptWebAdapterError(
                "ChatGPT returned a tool-call block that could not be relayed to Codex",
                { status: 502, errorType: "server_error", code: "native_tool_call_invalid", retryable: true },
              );
            }
            try { structuredOutputValidator?.(parsedReply.visibleText); }
            catch (error) {
              failureDetail = { category: "structured_output" };
              queueDeliveryState = "validation_failed";
              throw error;
            }
            const events: AdapterEvent[] = [];
            emitTextDeltas([parsedReply.visibleText], event => events.push(event));
            emitBrowserCompletion(
              { type: "final", answer },
              roundUsage({ answer, reasoning }),
              event => events.push(event),
            );
            commitReply(events);
          } catch (error) {
            deliveryDiagnostic("failed");
            throw error;
          } finally {
            await queueDelivery?.report(queueDeliveryState);
          }
        };
        try {
          await session.runExclusive(async () => {
            const replay = session.roundEvents(roundKey);
            const delivery = nativeQueueDeliveries.get(session.runtime);
            const completedReply = session.roundCompleted(roundKey) && !session.roundFailure(roundKey)
              && replay.some(event => event.type === "done" || event.type === "incomplete");
            try { replayEvents(replay, emit); }
            catch (error) {
              if (completedReply) await delivery?.report("write_failed");
              throw error;
            }
            if (completedReply) await delivery?.report(replay.some(event => event.type === "incomplete") ? "response_incomplete" : "response_written");
            if (session.roundCompleted(roundKey)) {
              const failure = session.roundFailure(roundKey);
              if (failure) throw failure;
              return;
            }
            if (session.roundHasTerminalEvent(roundKey)) {
              session.completeRound(roundKey);
              return;
            }
            const settled = session.settledOutcome();
            if (settled) {
              if (settled.type === "error") throw settled.error;
              if (session.runtime.handoff) {
                session.runtime.text.drain();
                const trace = session.runtime.trace.drain();
                session.appendRoundReasoning(roundKey, trace.map(event => event.text));
                emitRoundBatch(buffer => emitTraceEvents(trace, buffer));
                emitHandoffReply(session.roundReasoning(roundKey));
                return;
              }
              if (nativeToolsTurn) {
                const trace = session.runtime.trace.drain();
                session.runtime.text.drain();
                session.appendRoundReasoning(roundKey, trace.map(event => event.text));
                emitRoundBatch(buffer => emitTraceEvents(trace, buffer));
                if (session.runtime.text.value() !== settled.answer) {
                  throw new Error("ChatGPT browser Markdown stream did not reproduce the completed answer");
                }
                await emitNativeReply(settled.answer, session.roundReasoning(roundKey));
                return;
              }
              const trace = session.runtime.trace.drain();
              const completedTextDeltas = session.runtime.text.drain();
              const finalReplay = replay.length === 0
                && trace.length === 0
                && completedTextDeltas.length === 0
                ? session.eventsForFinalReplay()
                : [];
              if (finalReplay.length > 0) {
                session.appendRoundReasoning(roundKey, session.reasoningForFinalReplay());
                emitRoundEvents(finalReplay);
              } else {
                session.appendRoundReasoning(roundKey, trace.map(event => event.text));
                if (replay.length === 0 && !parsed._compactionRequest) {
                  emitRoundBatch(buffer => emitReadOnlyContextWarning(parsed, turnCapabilities, buffer));
                }
                emitRoundBatch(buffer => emitTraceEvents(trace, buffer));
                if (!bufferStructuredOutput) {
                  emitRoundBatch(buffer => emitTextDeltas(completedTextDeltas, buffer));
                }
              }
              if (session.runtime.text.value() !== settled.answer) {
                throw new Error("ChatGPT browser Markdown stream did not reproduce the completed answer");
              }
              if (!parsed._compactionRequest) validateToolCallBatch(parsed, []);
              structuredOutputValidator?.(settled.answer);
              if (bufferStructuredOutput) {
                emitRoundBatch(buffer => emitTextDeltas([settled.answer], buffer));
              }
              const reasoning = session.roundReasoning(roundKey);
              session.setFinalReasoning(reasoning);
              session.setFinalEvents(session.roundEvents(roundKey));
              emitRoundBatch(buffer => emitBrowserCompletion(
                settled,
                roundUsage({ answer: settled.answer, reasoning }),
                buffer,
              ));
              session.completeRound(roundKey);
              chatGptWebTurnRetryPolicy.clear(retryKey);
              return;
            }

            let turnToken: string | undefined;
            if (session.runtime.mode === "tools" && !session.runtime.handoff) {
              turnToken = await withAbort(session.runtime.token, incoming.abortSignal);
              if (!environment) throw new Error("Tool-capable ChatGPT web runtime lost its trusted environment");
              await broker.updateEnvironment(turnToken, environment);

              const outstanding = session.outstanding();
              if (outstanding.length > 0) {
                const results = currentToolResults(parsed, session);
                if (results.length === 0) {
                  const reasoning = session.reasoningForOutstandingReplay();
                  if (replay.length === 0) emitRoundEvents(session.eventsForOutstandingReplay());
                  emitRoundBatch(buffer => emitToolBatch(
                    outstanding,
                    roundUsage({ reasoning, toolRequests: outstanding }),
                    buffer,
                  ));
                  session.completeRound(roundKey);
                  return;
                }
                if (results.length !== outstanding.length) {
                  throw new Error(`Codex returned ${results.length} of ${outstanding.length} results for a parallel ChatGPT tool batch`);
                }
                for (const message of results) {
                  await broker.completeTool(turnToken, message.toolCallId, brokerResult(message));
                  session.runtime.externalProgress.recordToolResult();
                  session.markResultDelivered(message.toolCallId);
                }
              }
            } else if (session.outstanding().length > 0) {
              throw new Error("Read-only ChatGPT Web runtime cannot own local tool calls");
            }

            const toolWaitAbort = new AbortController();
            try {
              const roundReasoning = session.roundReasoning(roundKey);
              const emitNewTrace = (trace: ChatGptTraceEvent[]) => {
                roundReasoning.push(...trace.map(event => event.text));
                session.appendRoundReasoning(roundKey, trace.map(event => event.text));
                emitRoundBatch(buffer => emitTraceEvents(trace, buffer));
              };
              const emitNewText = (deltas: string[]) => {
                // Native-tools turns buffer every raw delta: block bodies must never stream to
                // Codex, so the visible text is emitted once from the parsed settled answer.
                if (!bufferStructuredOutput && !nativeToolsTurn && !session.runtime.handoff) emitRoundBatch(buffer => emitTextDeltas(deltas, buffer));
              };
              if (replay.length === 0 && !parsed._compactionRequest) {
                emitRoundBatch(buffer => emitReadOnlyContextWarning(parsed, turnCapabilities, buffer));
              }
              emitNewTrace(session.runtime.trace.drain());
              emitNewText(session.runtime.text.drain());
              const externalProgress = session.runtime.mode === "tools"
                ? session.runtime.externalProgress
                : undefined;
              const armNextTools = () => turnToken
                ? broker.nextToolBatch(turnToken, toolWaitAbort.signal).then(async requests => {
                  if (!externalProgress) {
                    throw new Error("ChatGPT broker returned tools for a read-only browser turn");
                  }
                  if (requests.length > 0) {
                    const revision = externalProgress.recordToolBatch(requests.length);
                    if (!session.runtime.manualControl) {
                      // The browser outcome is in the same race below and owns the semantic DOM and
                      // renderer deadlines. A second fixed timer here can retire an accepted turn
                      // while its same-tab observer is still recovering. Keep the causal barrier —
                      // tools are not emitted until the browser captures their text boundary — but
                      // let browser settlement or request cancellation end the wait.
                      await externalProgress.waitForToolBatchObservation(
                        revision,
                        toolWaitAbort.signal,
                      );
                    }
                    externalProgress.assertToolBatchActive(revision);
                  }
                  return { type: "tools" as const, requests };
                }).catch(error => toolWaitAbort.signal.aborted
                  ? new Promise<never>(() => {})
                  : Promise.reject(error))
                : undefined;
              let nextTools = armNextTools();
              const browserOutcome = session.browserOutcome.then(outcome => ({ type: "browser" as const, outcome }));
              const finishBrowserOutcome = async (completedOutcome: ChatGptBrowserOutcome): Promise<void> => {
                // Zero Risk completion and its owner-only empty-batch signal are resolved by the
                // same broker transition. Drain once more so the accepted final answer cannot be
                // overtaken by the terminal owner notification.
                emitNewTrace(session.runtime.trace.drain());
                emitNewText(session.runtime.text.drain());
                session.setFinalReasoning(roundReasoning);
                if (session.runtime.handoff) {
                  if (completedOutcome.type === "error") throw completedOutcome.error;
                  emitHandoffReply(roundReasoning);
                  session.setFinalEvents(session.roundEvents(roundKey));
                  return;
                }
                if (nativeToolsTurn) {
                  if (turnToken) await broker.revoke(turnToken);
                  if (completedOutcome.type === "error") throw completedOutcome.error;
                  if (session.runtime.text.value() !== completedOutcome.answer) {
                    throw new Error("ChatGPT browser Markdown stream did not reproduce the completed answer");
                  }
                  // Raw text was never streamed for this turn; the settled answer alone decides
                  // between relayed tool calls and the final answer.
                  await emitNativeReply(completedOutcome.answer, roundReasoning);
                  session.setFinalEvents(session.roundEvents(roundKey));
                  return;
                }
                session.setFinalEvents(session.roundEvents(roundKey));
                if (turnToken) await broker.revoke(turnToken);
                if (completedOutcome.type === "error") throw completedOutcome.error;
                if (session.runtime.text.value() !== completedOutcome.answer) {
                  throw new Error("ChatGPT browser Markdown stream did not reproduce the completed answer");
                }
                if (!parsed._compactionRequest) validateToolCallBatch(parsed, []);
                structuredOutputValidator?.(completedOutcome.answer);
                if (bufferStructuredOutput) {
                  emitRoundBatch(buffer => emitTextDeltas([completedOutcome.answer], buffer));
                }
                emitRoundBatch(buffer => emitBrowserCompletion(
                  completedOutcome,
                  roundUsage({ answer: completedOutcome.answer, reasoning: roundReasoning }),
                  buffer,
                ));
                session.completeRound(roundKey);
                chatGptWebTurnRetryPolicy.clear(retryKey);
              };
              const waitForTrace = () => session.runtime.trace.wait(toolWaitAbort.signal)
                .then(() => ({ type: "trace" as const }))
                .catch(error => toolWaitAbort.signal.aborted
                  ? new Promise<never>(() => {})
                  : Promise.reject(error));
              const waitForText = () => session.runtime.text.wait(toolWaitAbort.signal)
                .then(() => ({ type: "text" as const }))
                .catch(error => toolWaitAbort.signal.aborted
                  ? new Promise<never>(() => {})
                  : Promise.reject(error));
              let nextTrace = waitForTrace();
              let nextText = waitForText();
              for (;;) {
                const next = await withAbort(
                  Promise.race([
                    ...(nextTools ? [nextTools] : []),
                    browserOutcome,
                    nextTrace,
                    nextText,
                  ]),
                  incoming.abortSignal,
                );
                if (next.type === "trace") {
                  emitNewTrace(session.runtime.trace.drain());
                  nextTrace = waitForTrace();
                  continue;
                }
                if (next.type === "text") {
                  emitNewText(session.runtime.text.drain());
                  nextText = waitForText();
                  continue;
                }
                emitNewTrace(session.runtime.trace.drain());
                emitNewText(session.runtime.text.drain());
                if (next.type === "browser") {
                  await finishBrowserOutcome(next.outcome);
                  return;
                }
                if (!turnToken || session.runtime.mode !== "tools" || !externalProgress) {
                  throw new Error("Read-only ChatGPT Web runtime received a broker tool batch");
                }
                if (next.requests.length === 0) {
                  if (!session.runtime.manualControl) {
                    throw new Error("ChatGPT tool bridge returned an empty batch");
                  }
                  await finishBrowserOutcome(await session.browserOutcome);
                  return;
                }
                validateToolCallBatch(parsed, next.requests);
                session.setOutstanding(next.requests, roundReasoning, session.roundEvents(roundKey));
                emitRoundBatch(buffer => emitToolBatch(
                  next.requests,
                  roundUsage({ reasoning: roundReasoning, toolRequests: next.requests }),
                  buffer,
                ));
                session.completeRound(roundKey);
                return;
              }
            } finally {
              toolWaitAbort.abort();
            }
          });
        } catch (error) {
          if (error instanceof ChatGptIncompleteResponse && !incoming.abortSignal?.aborted) {
            // The browser/helper has finished its cleanup. This result carries only verified
            // public text, but it never authorizes a tool batch or a compaction checkpoint.
            await session.physicalSettlement;
            await session.runExclusive(async () => {
              const queueDelivery = nativeQueueDeliveries.get(session.runtime);
              const prior = session.roundEvents(roundKey);
              if (prior.some(event => event.type === "incomplete")) {
                try { replayEvents(prior, emit); }
                catch (deliveryError) { await queueDelivery?.report("write_failed"); throw deliveryError; }
                await queueDelivery?.report("response_incomplete");
                return;
              }
              const visible = parsed._compactionRequest ? ""
                : nativeToolsTurn ? splitNativeToolCallBlocks(error.text).visibleText : error.text;
              const alreadyEmitted = prior
                .filter((event): event is Extract<AdapterEvent, { type: "text_delta" }> => event.type === "text_delta" && event.phase !== "commentary")
                .map(event => event.text).join("");
              if (!visible.startsWith(alreadyEmitted)) throw new Error("Incomplete ChatGPT text conflicts with previously delivered text", { cause: error });
              const events: AdapterEvent[] = [];
              emitTextDeltas([visible.slice(alreadyEmitted.length)], event => events.push(event));
              events.push({ type: "incomplete", reason: error.reason, message: error.message, retryable: false, endTurn: false,
                usage: roundUsage({ answer: visible, reasoning: session.roundReasoning(roundKey) }) });
              // Canonical state is complete before touching a fallible observer. Reconnects replay
              // this same incomplete result and can repair a failed delivery receipt without sending.
              session.appendRoundEvents(roundKey, events);
              session.completeRound(roundKey);
              chatGptWebTurnRetryPolicy.clear(retryKey);
              try {
                deliverRoundEvents(events);
              } catch (deliveryError) {
                await queueDelivery?.report("write_failed");
                throw deliveryError;
              }
              await queueDelivery?.report("response_incomplete");
              diagnosticEvent("info", "browser.response_incomplete", { traceId, reason: error.reason,
                chars: visible.length, continuationCount: error.continuationCount, compaction: parsed._compactionRequest === true });
            });
            return;
          }
          if (incoming.abortSignal?.aborted && error instanceof DOMException && error.name === "AbortError") {
            if (session.runtime.manualControl) {
              // Zero Risk is user-driven and has no DOM observer that can distinguish continued
              // work from a stopped native turn. A closed Responses stream is therefore terminal:
              // revoke the MCP capability and release the Launcher tab instead of leaving a task
              // that Codex already shows as stopped waiting forever.
              chatGptTurnSessions.retire(executionKey, session);
            }
            // Automatic browser turns keep their exact execution and journal for reconnect. Their
            // owned DOM observer can continue proving the same accepted ChatGPT submission.
            throw error;
          }
          const turnError = submittedTurnFailure(session, error);
          const handledError = turnError instanceof ChatGptWebAdapterError && turnError.retryable
            ? chatGptWebTurnRetryPolicy.recordRetryableFailure(retryKey, turnError, Date.now(),
              Math.min(turnError.mcpRemote ? 2 : 3, provider.chatgptWeb?.runtimeParameters?.maxRetries ?? 3))
            : turnError;
          if (!(turnError instanceof ChatGptWebAdapterError && turnError.retryable)) {
            if (turnError instanceof ChatGptWebAdapterError && (turnError.mcpRemote || mode.localTools)) {
              // Manual progress can be appended to a native reconnect just like automatic
              // prose, changing its round hash without creating a new user turn.
              chatGptWebTurnRetryPolicy.recordTerminalFailure(retryKey, turnError);
            } else chatGptWebTurnRetryPolicy.clear(retryKey);
          }
          if (handledError instanceof ChatGptWebAdapterError && handledError.retryable) {
            chatGptTurnSessions.retire(executionKey, session);
          } else {
            // A reconnect observes the same failed operation, including an unclassified
            // preparation error. Retiring it would reopen the same durable queue receipt and
            // replace the original cause with a replay/identity error. Only an explicitly
            // retryable failure gets a new attempt; a new user instruction has its own identity.
            session.cancel();
          }
          if (session.runtime.mode === "tools") {
            void session.runtime.token.then(turnToken => broker.revoke(turnToken)).catch(() => {});
          }
          if (handledError instanceof ChatGptWebAdapterError) {
            emitRoundEvent({
              type: "error",
              message: handledError.message,
              status: handledError.status,
              errorType: handledError.errorType,
              code: handledError.code,
              retryable: handledError.retryable,
            });
            session.completeRound(roundKey);
            return;
          }
          session.failRound(roundKey, turnError);
          chatGptWebTurnRetryPolicy.clear(retryKey);
          throw turnError;
        }
      };

      // Arm this before any awaited work, including environment lookup and owner retirement.
      const heartbeat = setInterval(
        () => emit({ type: "heartbeat" }),
        CHATGPT_WEB_ADAPTER_HEARTBEAT_MS,
      );
      try {
        emit({ type: "heartbeat" });
        try { await requireLicense(); }
        catch (error) {
          if (!(error instanceof LicenseError)) throw error;
          throw new ChatGptWebAdapterError(error.message, { status: 403, errorType: "permission_error", code: `license_${error.state}`, retryable: false });
        }
        await runChatGptWebTurn();
      } finally {
        clearInterval(heartbeat);
      }
    },
  };
}
