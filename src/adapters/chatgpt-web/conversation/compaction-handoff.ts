import { parseDataUrl } from "../../image";
import { createHash } from "node:crypto";
import type {
  CodexContentPart,
  CodexParsedRequest,
  CodexToolResultMessage,
} from "../../../types";
import { extractChatGptCompactionSourceRevision } from "../prompt/environment";
import type { ChatGptBrowserWorker } from "../browser/browser-worker";
import { ChatGptCompactionHandoffAccepted, ChatGptWebAdapterError } from "../adapter-error";
import type { CompactionTransactionHandle } from "./compaction-transaction";
import type { ChatGptWebCapabilities } from "../model";
import {
  activeCompactionToolResultInstruction,
  structuredCompactionHandoffInstruction,
  zeroRiskActiveCompactionToolResultInstruction,
} from "../tools/native-compaction-control";
import type { BrokerToolResult, TurnBroker, TurnBrokerOwner } from "../tools/turn-broker";
import type { ChatGptTurnSession } from "../tools/turn-execution";

export const LATEST_USER_PROMPT_MARKER = "CODEX_LATEST_USER_PROMPT_JSON";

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

function structuredContent(text: string): unknown | undefined {
  try {
    const parsed: unknown = JSON.parse(text);
    return parsed !== null && typeof parsed === "object" ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function toolResult(message: CodexToolResultMessage): BrokerToolResult {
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

function interruptedByActiveCompaction(): BrokerToolResult {
  return {
    content: [{ type: "text", text: activeCompactionToolResultInstruction() }],
    isError: true,
  };
}

function withZeroRiskCompactionInstruction(result: BrokerToolResult): BrokerToolResult {
  return {
    ...result,
    content: [
      ...result.content,
      {
        type: "text",
        text: zeroRiskActiveCompactionToolResultInstruction(true),
      },
    ],
  };
}

function interruptedByZeroRiskCompaction(): BrokerToolResult {
  return {
    content: [{
      type: "text",
      text: zeroRiskActiveCompactionToolResultInstruction(false),
    }],
    isError: true,
  };
}

function userPromptText(content: unknown): string | undefined {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return undefined;
  const text = content.flatMap(part => {
    if (!part || typeof part !== "object" || Array.isArray(part)) return [];
    const value = part as { type?: unknown; text?: unknown };
    return (value.type === "input_text" || value.type === "text") && typeof value.text === "string"
      ? [value.text]
      : [];
  }).join("\n");
  return text || undefined;
}

export function canonicalizeCompactionHandoff(
  parsed: CodexParsedRequest,
  summary: string,
): string {
  const normalized = summary.trim();
  if (!normalized) throw new Error("ChatGPT returned an empty structured compaction handoff");
  const latestUserPrompt = userPromptText(extractChatGptCompactionSourceRevision(parsed).content);
  if (latestUserPrompt === undefined) {
    throw new Error("ChatGPT compaction source has no canonical latest user prompt");
  }
  const appendix = `${LATEST_USER_PROMPT_MARKER}\n${JSON.stringify(latestUserPrompt)}`;
  const markerOffset = normalized.lastIndexOf(`\n${LATEST_USER_PROMPT_MARKER}\n`);
  if (markerOffset < 0) return `${normalized}\n\n${appendix}`;
  if (normalized.slice(markerOffset + 1).trimEnd() !== appendix) {
    throw new Error("ChatGPT compaction handoff contains a conflicting latest-user marker");
  }
  return normalized;
}

function currentToolResults(
  parsed: CodexParsedRequest,
  session: ChatGptTurnSession,
): Map<string, CodexToolResultMessage> {
  const results = new Map<string, CodexToolResultMessage>();
  for (const message of parsed.context.messages) {
    if (message.role !== "toolResult" || !session.hasOutstanding(message.toolCallId)) continue;
    if (results.has(message.toolCallId)) {
      throw new Error(`Codex returned duplicate results for tool call ${message.toolCallId}`);
    }
    results.set(message.toolCallId, message);
  }
  return results;
}

export const COMPACTION_GENERATION_TIMEOUT_MS = 15 * 60_000;
// Outlasts the answer extraction allowance, so a failed extraction reports its own cause.
export const COMPACTION_SETTLEMENT_TIMEOUT_MS = 180_000;
export const COMPACTION_OWNER_RELEASE_TIMEOUT_MS = 120_000;

/** Queue and preparation own their budgets; generation starts only at submission. */
export class CompactionStageTimers {
  private readonly deadline = new AbortController();
  readonly signal: AbortSignal;
  private timer?: ReturnType<typeof setTimeout>;
  private stage?: "generation" | "settlement" | "prior_owner_release";

  constructor(signal?: AbortSignal) {
    this.signal = signal ? AbortSignal.any([signal, this.deadline.signal]) : this.deadline.signal;
  }

  startGeneration(): void {
    if (this.stage === "generation") return;
    this.arm("generation", COMPACTION_GENERATION_TIMEOUT_MS);
  }

  startSettlement(): void {
    if (this.stage === "settlement") return;
    this.arm("settlement", COMPACTION_SETTLEMENT_TIMEOUT_MS);
  }

  startOwnerRelease(): void {
    this.arm("prior_owner_release", COMPACTION_OWNER_RELEASE_TIMEOUT_MS);
  }

  dispose(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
  }

  private arm(stage: NonNullable<CompactionStageTimers["stage"]>, timeoutMs: number): void {
    if (this.signal.aborted) return;
    this.dispose();
    this.stage = stage;
    this.timer = setTimeout(() => this.deadline.abort(new ChatGptWebAdapterError(
      `ChatGPT compaction ${stage} timed out after ${timeoutMs}ms`,
      { status: 409, errorType: "invalid_request_error", code: "compaction_handoff_timeout", retryable: false },
    )), timeoutMs);
    this.timer.unref?.();
  }
}

export async function withCompactionOwnerRelease<T>(
  operation: (signal: AbortSignal) => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  const stage = new CompactionStageTimers(signal);
  stage.startOwnerRelease();
  try {
    stage.signal.throwIfAborted();
    return await withCompactionAbort(operation(stage.signal), stage.signal);
  } finally {
    stage.dispose();
  }
}

function abortReason(signal: AbortSignal): Error {
  return signal.reason instanceof Error
    ? signal.reason
    : new DOMException("ChatGPT compaction handoff aborted", "AbortError");
}

function withCompactionAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(abortReason(signal));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(abortReason(signal));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      value => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      error => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

export async function settleActiveCompactionSource(
  parsed: CodexParsedRequest,
  source: ChatGptTurnSession,
  broker: TurnBroker,
  signal?: AbortSignal,
): Promise<{ answer: string; compactionInstructionDelivered: boolean }> {
  return withCompactionOwnerRelease(signal => source.runExclusive(async () => {
    if (signal?.aborted) {
      source.cancel(abortReason(signal));
      throw abortReason(signal);
    }
    if (!source.isActive() || source.runtime.mode !== "tools") {
      throw new Error("The active ChatGPT compaction source has no MCP tool boundary");
    }
    const outstanding = source.outstanding();
    const results = currentToolResults(parsed, source);
    if (results.size !== outstanding.length) {
      throw new Error(
        `Codex supplied ${results.size} of ${outstanding.length} required tool results for compaction`,
      );
    }
    let token: string | undefined;
    try {
      token = await source.runtime.token;
      broker.requestCompaction(token, interruptedByActiveCompaction());
      for (const request of outstanding) {
        const result = results.get(request.callId)!;
        await broker.completeTool(
          token,
          request.callId,
          toolResult(result),
        );
        source.runtime.externalProgress.recordToolResult();
        source.markResultDelivered(request.callId);
      }
      const browserOutcome = await withCompactionAbort(source.browserOutcome, signal);
      if (browserOutcome.type === "error") throw browserOutcome.error;
      const compactionInstructionDelivered = broker.compactionDeliveryCount(token) > 0;
      // The one structured checkpoint message reuses this exact retained tab. It must not race the
      // helper's /turn/end handshake for the response that consumed the canonical tool results.
      // `requestCompaction` leaves those results untouched and only intercepts a later tool call, so
      // a zero delivery count proves that this is an ordinary publishable terminal response.
      await withCompactionAbort(source.physicalSettlement, signal);
      return {
        answer: browserOutcome.answer,
        compactionInstructionDelivered,
      };
    } catch (error) {
      if (signal?.aborted) source.cancel(abortReason(signal));
      throw error;
    } finally {
      if (token) await broker.revoke(token);
    }
  }), signal);
}

export async function settleActiveZeroRiskCompactionSource(
  parsed: CodexParsedRequest,
  source: ChatGptTurnSession,
  broker: TurnBrokerOwner,
  signal?: AbortSignal,
): Promise<string | undefined> {
  const stages = new CompactionStageTimers(signal);
  stages.startOwnerRelease();
  signal = stages.signal;
  try {
    return await withCompactionAbort(source.runExclusive(async () => {
      if (signal?.aborted) {
        source.cancel(abortReason(signal));
        throw abortReason(signal);
      }
      if (!source.isActive() || source.runtime.mode !== "tools" || !source.runtime.manualControl) {
        throw new Error("The active Zero Risk compaction source has no manual MCP tool boundary");
      }
      const outstanding = source.outstanding();
      const results = currentToolResults(parsed, source);
      if (results.size !== outstanding.length) {
        throw new Error(
          `Codex supplied ${results.size} of ${outstanding.length} required tool results for Zero Risk compaction`,
        );
      }
      let token: string | undefined;
      try {
        token = await source.runtime.token;
        const interruptedQueued = await broker.requestCompaction(
          token,
          interruptedByZeroRiskCompaction(),
        );
        if (interruptedQueued > 0) stages.startGeneration();
        for (const [index, request] of outstanding.entries()) {
          const result = results.get(request.callId)!;
          const canonical = toolResult(result);
          await broker.completeTool(
            token,
            request.callId,
            interruptedQueued === 0 && index === outstanding.length - 1
              ? withZeroRiskCompactionInstruction(canonical)
              : canonical,
          );
          source.runtime.externalProgress.recordToolResult();
          source.markResultDelivered(request.callId);
          if (index === outstanding.length - 1) stages.startGeneration();
        }
        const browserOutcome = await withCompactionAbort(source.browserOutcome, signal);
        if (browserOutcome.type === "error") throw browserOutcome.error;
        stages.startSettlement();
        await withCompactionAbort(source.physicalSettlement, signal);
        const instructionDelivered = outstanding.length > 0
          || await broker.compactionDeliveryCount(token) > 0;
        if (!instructionDelivered) return undefined;
        const summary = browserOutcome.answer.trim();
        if (!summary) throw new Error("The active Zero Risk response returned an empty compaction summary");
        return summary;
      } catch (error) {
        if (signal?.aborted) source.cancel(abortReason(signal));
        throw error;
      } finally {
        if (token) await broker.revoke(token);
      }
    }), signal);
  } finally {
    stages.dispose();
  }
}

export async function requestRetainedCompactionHandoff(
  worker: ChatGptBrowserWorker,
  parsed: CodexParsedRequest,
  source: ChatGptTurnSession,
  broker: TurnBroker,
  capabilities: ChatGptWebCapabilities,
  traceId: string,
  signal?: AbortSignal,
  retainOwnershipUntil: (settlement: Promise<void>) => void = () => {},
): Promise<string> {
  const conversationKey = source.conversationKey();
  if (!conversationKey) throw new Error("The completed ChatGPT source has no retained conversation identity");
  const stages = new CompactionStageTimers(signal);
  const operationSignal = stages.signal;
  const browserAbort = new AbortController();
  const abortBrowser = () => browserAbort.abort(operationSignal.reason);
  let transaction: CompactionTransactionHandle | undefined;
  let browser: Promise<string> | undefined;
  if (operationSignal.aborted) abortBrowser();
  else operationSignal.addEventListener("abort", abortBrowser, { once: true });
  try {
    let resolvePrepared!: (value: CompactionTransactionHandle) => void;
    const transactionReady = new Promise<CompactionTransactionHandle>(resolve => { resolvePrepared = resolve; });
    let preparing: Promise<{ text: string; images: []; release: () => void }> | undefined;
    const prepare = () => preparing ??= (async () => {
      transaction = await broker.beginCompactionTransaction(traceId, operationSignal);
      if (operationSignal.aborted) { broker.abortCompactionTransaction(transaction.token); operationSignal.throwIfAborted(); }
      resolvePrepared(transaction);
      return { text: structuredCompactionHandoffInstruction(transaction), images: [] as [], release: () => {} };
    })();
    browser = worker.run({
      scheduling: {
        id: createHash("sha256").update(`compaction:${traceId}`).digest("hex"),
        groupId: source.nativeThreadId ?? source.ownerKey ?? conversationKey,
        model: parsed.modelId, mode: "compaction", bytes: 4096,
        ...(parsed.options.reasoning ? { effort: parsed.options.reasoning } : {}),
      },
      traceId,
      modelId: parsed.modelId,
      modelFamily: parsed._chatgptModelFamily,
      reasoning: parsed.options.reasoning,
      usagePurpose: "compaction",
      compaction: true,
      // The retained connector exposes only the one-shot control token embedded above. It does
      // not receive an ordinary Codex tool environment for this checkpoint message.
      capabilities: { ...capabilities, localToolsEnabled: false },
      nativeConnector: true,
      onSubmitted: () => stages.startGeneration(),
      // Worker contract: generation is complete before extraction and physical cleanup.
      onResponseCompleted: () => stages.startSettlement(),
      prepare,
      prepareResume: prepare,
      conversationKey,
      requireRetainedConversation: true,
      abortSignal: browserAbort.signal,
      onTextDelta: () => {},
    });
    retainOwnershipUntil(browser.then(() => undefined, () => undefined));
    // A completed browser response still owes the exact structured control handoff.
    void browser.then(() => stages.startSettlement(), () => {}).catch(() => {});
    const browserFailure = browser.then<never>(
      () => new Promise<never>(() => {}),
      error => { throw error; },
    );
    const summary = await withCompactionAbort(
      Promise.race([
        transactionReady.then(ready => broker.waitForCompactionHandoff(ready.token, operationSignal)),
        browserFailure,
      ]),
      operationSignal,
    );
    stages.startSettlement();
    // The one-shot control submission is the terminal event for this purpose-built response.
    // ChatGPT may render no assistant text after a tool-only response, and therefore no Copy
    // action. End our owned turn explicitly and wait for the launcher/helper cleanup handshake.
    browserAbort.abort(new ChatGptCompactionHandoffAccepted());
    await withCompactionAbort(
      browser.then(() => undefined, error => {
        // The owner intentionally ends a tool-only response after its exact handoff.
        // A real browser failure (including an incomplete response) still invalidates it.
        const accepted = browserAbort.signal.reason;
        // Helper IPC serializes the worker's accepted DOMException as a structured 499,
        // then reconstructs ChatGptWebAdapterError. Do not accept unrelated cancellations.
        const acknowledged = error instanceof DOMException && error.name === "AbortError"
          || error instanceof ChatGptWebAdapterError && error.name === "AbortError"
            && error.status === 499 && error.errorType === "client_closed_request"
            && error.code === "client_cancelled" && error.retryable === false
            && error.message === accepted?.message;
        if (!(accepted instanceof ChatGptCompactionHandoffAccepted && acknowledged)) throw error;
      }),
      operationSignal,
    );
    operationSignal.throwIfAborted();
    return summary;
  } finally {
    stages.startSettlement();
    browserAbort.abort();
    if (transaction) broker.abortCompactionTransaction(transaction.token);
    if (browser) {
      // Logical cancellation is not physical retirement. The retained-session owner tracks
      // physical settlement separately, so this helper must not turn its own deadline into an
      // unbounded wait when the worker does not acknowledge abort immediately.
      await withCompactionAbort(
        browser.then(() => undefined, () => undefined),
        operationSignal,
      ).catch(() => {});
    }
    operationSignal.removeEventListener("abort", abortBrowser);
    stages.dispose();
  }
}

interface CachedCompactionRun {
  updatedAt: number;
  ownerKey: string;
  traceIds: ReadonlySet<string>;
  nativeThreadId?: string;
  nativeTurnId?: string;
  abort: AbortController;
  active: boolean;
  promise: Promise<string>;
  settlement: Promise<void>;
}

interface StructuredCompactionInterruption {
  createdAt: number;
  reason: Error;
}

export interface StructuredCompactionOwner {
  ownerKey: string;
  /** Every externally addressable browser trace owned by this structured compaction. */
  traceIds: readonly string[];
  /** Exact native Codex owner, when supplied by the current Responses request. */
  nativeThreadId?: string;
  nativeTurnId?: string;
}

const structuredCompactionRuns = new Map<string, CachedCompactionRun>();
const structuredCompactionOwners = new Map<string, Promise<void>>();
const structuredCompactionInterruptions = new Map<string, StructuredCompactionInterruption>();
const STRUCTURED_COMPACTION_RUN_TTL_MS = 30 * 60_000;

function nativeTurnIdentityKey(threadId: string, turnId: string): string {
  if (!threadId.trim() || !turnId.trim()) {
    throw new Error("Structured compaction requires non-empty native thread and turn ids");
  }
  return JSON.stringify([threadId, turnId]);
}

function rememberStructuredCompactionInterruption(threadId: string, turnId: string, reason: Error): void {
  const identity = nativeTurnIdentityKey(threadId, turnId);
  const now = Date.now();
  pruneStructuredCompactionInterruptions(now);
  const existing = structuredCompactionInterruptions.get(identity);
  if (existing) {
    existing.createdAt = now;
    return;
  }
  structuredCompactionInterruptions.set(identity, { createdAt: now, reason });
}

function structuredCompactionInterruption(owner: StructuredCompactionOwner): Error | undefined {
  if (owner.nativeThreadId === undefined && owner.nativeTurnId === undefined) return undefined;
  pruneStructuredCompactionInterruptions();
  return structuredCompactionInterruptions.get(
    nativeTurnIdentityKey(owner.nativeThreadId ?? "", owner.nativeTurnId ?? ""),
  )?.reason;
}

function pruneStructuredCompactionInterruptions(now = Date.now()): void {
  const cutoff = now - STRUCTURED_COMPACTION_RUN_TTL_MS;
  for (const [identity, interruption] of structuredCompactionInterruptions) {
    if (interruption.createdAt < cutoff) structuredCompactionInterruptions.delete(identity);
  }
}

function pruneStructuredCompactionRuns(): void {
  const now = Date.now();
  const cutoff = now - STRUCTURED_COMPACTION_RUN_TTL_MS;
  for (const [candidate, run] of structuredCompactionRuns) {
    if (!run.active && run.updatedAt < cutoff) structuredCompactionRuns.delete(candidate);
  }
  pruneStructuredCompactionInterruptions(now);
}

/** Replay the exact request's success or failure without sending its source history again. */
export function existingStructuredCompactionRun(key: string): Promise<string> | undefined {
  pruneStructuredCompactionRuns();
  return structuredCompactionRuns.get(key)?.promise;
}

export function runStructuredCompactionOnce(
  key: string,
  owner: StructuredCompactionOwner,
  start: (operatorSignal: AbortSignal, retainOwnershipUntil: (settlement: Promise<void>) => void) => Promise<string>,
): Promise<string> {
  pruneStructuredCompactionRuns();
  const existing = structuredCompactionRuns.get(key);
  if (existing) return existing.promise;
  const interrupted = structuredCompactionInterruption(owner);
  if (interrupted) return Promise.reject(interrupted);
  const abort = new AbortController();
  const previousOwner = structuredCompactionOwners.get(owner.ownerKey);
  const physicalSettlements: Promise<void>[] = previousOwner ? [previousOwner] : [];
  const promise = Promise.resolve().then(async () => {
    if (previousOwner) await withCompactionOwnerRelease(signal => withCompactionAbort(previousOwner, signal), abort.signal);
    if (abort.signal.aborted) throw abortReason(abort.signal);
    const summary = await start(abort.signal, settlement => { physicalSettlements.push(settlement.catch(() => {})); });
    // A source may settle successfully while cancellation is already retiring its owner.
    // The interrupted transaction cannot publish that late summary as replacement history.
    if (abort.signal.aborted) throw abortReason(abort.signal);
    return summary;
  });
  // Return a deadline failure promptly, while its physical browser owner still blocks retries
  // and cancel-all completion. A cancelled queued run must also retain its predecessor's gate.
  const ownerSettlement = promise.then(() => undefined, () => undefined).then(async () => {
    await Promise.allSettled(physicalSettlements);
    run.active = false;
    // Queue, generation and physical cleanup do not consume the terminal receipt lifetime.
    // Retain failures as well as successes: only a different native request may start again.
    run.updatedAt = Date.now();
    if (structuredCompactionOwners.get(owner.ownerKey) === ownerSettlement) {
      structuredCompactionOwners.delete(owner.ownerKey);
    }
  });
  const run: CachedCompactionRun = {
    updatedAt: Date.now(),
    ownerKey: owner.ownerKey,
    traceIds: new Set(owner.traceIds),
    ...(owner.nativeThreadId ? { nativeThreadId: owner.nativeThreadId } : {}),
    ...(owner.nativeTurnId ? { nativeTurnId: owner.nativeTurnId } : {}),
    abort,
    active: true,
    promise,
    settlement: ownerSettlement,
  };
  structuredCompactionRuns.set(key, run);
  structuredCompactionOwners.set(owner.ownerKey, ownerSettlement);
  return promise;
}

function beginCancelStructuredCompactionRuns(
  matches: (run: CachedCompactionRun) => boolean,
  reason: Error,
): { cancelled: number; settlement: Promise<void> } {
  const runs = [...structuredCompactionRuns.values()].filter(run => run.active && matches(run));
  for (const run of runs) {
    if (!run.abort.signal.aborted) run.abort.abort(reason);
  }
  return { cancelled: runs.length, settlement: Promise.allSettled(runs.map(run => run.settlement)).then(() => undefined) };
}

export function hasStructuredCompactionNativeTurn(threadId: string, turnId: string): boolean {
  return [...structuredCompactionRuns.values()].some(run => run.active
    && run.nativeThreadId === threadId && run.nativeTurnId === turnId);
}

/** Begin cancelling the structured compaction owned by one exact native Codex turn. */
export function cancelStructuredCompactionNativeTurn(
  threadId: string,
  turnId: string,
  reason: Error,
): { cancelled: number; settlement: Promise<void> } {
  // Record before scanning active owners. Registration and cancellation share this synchronous
  // boundary, so either registration wins and is aborted below, or interruption wins and the later
  // registration rejects without invoking its detached work.
  rememberStructuredCompactionInterruption(threadId, turnId, reason);
  const runs = [...structuredCompactionRuns.values()].filter(run => (
    run.active
    && run.nativeThreadId === threadId
    && run.nativeTurnId === turnId
  ));
  for (const run of runs) {
    if (!run.abort.signal.aborted) run.abort.abort(reason);
  }
  return {
    cancelled: runs.length,
    settlement: Promise.allSettled(runs.map(run => run.settlement)).then(() => undefined),
  };
}

/** Cancel a user-requested compaction without treating an HTTP observer disconnect as terminal. */
export function beginCancelStructuredCompactionTrace(traceId: string, reason: Error): { cancelled: number; settlement: Promise<void> } {
  return beginCancelStructuredCompactionRuns(run => run.traceIds.has(traceId), reason);
}

export async function cancelStructuredCompactionTrace(traceId: string, reason: Error): Promise<number> {
  const cancellation = beginCancelStructuredCompactionTrace(traceId, reason);
  await cancellation.settlement;
  return cancellation.cancelled;
}

/** Cancel every active compaction owner and wait for its browser/helper cleanup. */
export async function cancelAllStructuredCompactions(reason: Error): Promise<number> {
  const cancellation = beginCancelStructuredCompactionRuns(() => true, reason);
  await cancellation.settlement;
  return cancellation.cancelled;
}
