import { PREFIX as DIAGNOSTIC_PREFIX } from "../../../../launcher/shared/diagnostic-event.cjs";
import { operationStage } from "../../../runtime/operation-stage";
import { validateContextFile } from "../prompt/context-attachments";
import { validateInputFiles } from "../prompt/file-attachments";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { notifyLauncherTurn, readLauncherBrowserHostDescriptor } from "../../../browser/launcher-client";
import { ChatGptCompactionHandoffAccepted, ChatGptIncompleteResponse, ChatGptWebAdapterError } from "../adapter-error";
import { diagnosticError, diagnosticEvent } from "../../../diagnostics";
import { attachInterruption, correlationContext, observeInterruption, parseInterruption, readInterruption } from "../../../interruption-diagnostics";
import type { BrowserHelperError, BrowserHelperIncomplete } from "./browser-helper-error";
import { validMcpRemoteFailure } from "../../../../launcher/shared/mcp-remote-error.cjs";
import type { CompiledChatGptWebPrompt } from "../prompt/compile";
import type { BrowserTurn, ResolvedBrowserConfig } from "./browser-worker";
import { TEXT_CONTINUATION_FEATURE, isTextContinuationReservation, isTextContinuationReservationId } from "../tools/completion-fence";
import {
  parseChatGptLunaCheckpoint,
  type ChatGptLunaCheckpoint,
} from "../conversation/rolling-checkpoint";

interface PendingTurn {
  context: Record<string, string>;
  turn: BrowserTurn;
  resolve: (value: string) => void;
  reject: (error: Error) => void;
  abortListener?: () => void;
  sent?: boolean;
  prepared?: CompiledChatGptWebPrompt & { release: () => void };
  localFailure?: Error;
  progressForwarding?: AbortController;
}

type HelperMessage =
  | { type: "ready"; features?: string[] }
  | { type: "event"; id: string; event: "heartbeat" | "send_activated" | "submitted" | "response_completed" | "reasoning" | "commentary" | "text"; text?: string; continuation?: boolean }
  | { type: "event"; id: string; event: "tool_batch_observed"; revision: number }
  | { type: "event"; id: string; event: "completion_fence_begin"; requestId: number }
  | { type: "event"; id: string; event: "text_continuation_reserve"; requestId: number; expectedRevision: number; attempt: number }
  | { type: "event"; id: string; event: "completion_fence_commit"; requestId: number; revision: number; browserReply?: string; reservationId?: string }
  | { type: "event"; id: string; event: "prepared_selected"; reused: boolean }
  | { type: "event"; id: string; event: "luna_checkpoint"; checkpoint: ChatGptLunaCheckpoint; answerHash: string }
  | { type: "result"; id: string; text: string }
  | BrowserHelperIncomplete
  | BrowserHelperError;

function parseHelperMessage(line: string): HelperMessage {
  let value: unknown;
  try { value = JSON.parse(line); }
  catch { throw new Error("Launcher browser helper message is not valid JSON"); }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Launcher browser helper message is not an object");
  }
  const message = value as Record<string, unknown>;
  if (message.type === "ready") {
    const features = message.features;
    if (features !== undefined
      && (!Array.isArray(features) || features.some(feature => typeof feature !== "string"))) {
      throw new Error("Launcher browser helper advertised invalid features");
    }
    return { type: "ready", ...(features ? { features: features as string[] } : {}) };
  }
  if (typeof message.id !== "string" || !message.id) {
    throw new Error("Launcher browser helper message has no turn identity");
  }
  if (message.type === "event") {
    const event = message.event;
    if (event === "tool_batch_observed") {
      if (!Number.isSafeInteger(message.revision) || (message.revision as number) <= 0) {
        throw new Error("Launcher browser helper tool-boundary revision is invalid");
      }
      return { type: "event", id: message.id, event, revision: message.revision as number };
    }
    if (event === "completion_fence_begin") {
      if (!Number.isSafeInteger(message.requestId) || (message.requestId as number) <= 0) {
        throw new Error("Launcher browser helper completion fence request id is invalid");
      }
      return { type: "event", id: message.id, event, requestId: message.requestId as number };
    }
    if (event === "completion_fence_commit") {
      if (message.browserReply !== undefined && typeof message.browserReply !== "string") {
        throw new Error("Launcher browser helper observed reply is invalid");
      }
      if (message.reservationId !== undefined && !isTextContinuationReservationId(message.reservationId)) {
        throw new Error("Launcher browser helper text continuation reservation id is invalid");
      }
      if (!Number.isSafeInteger(message.requestId) || (message.requestId as number) <= 0
        || !Number.isSafeInteger(message.revision) || (message.revision as number) < 0) {
        throw new Error("Launcher browser helper completion fence revision is invalid");
      }
      return {
        type: "event",
        id: message.id,
        event,
        requestId: message.requestId as number,
        revision: message.revision as number,
        ...(message.browserReply !== undefined ? { browserReply: message.browserReply as string } : {}),
        ...(message.reservationId !== undefined ? { reservationId: message.reservationId as string } : {}),
      };
    }
    if (event === "text_continuation_reserve") {
      if (Object.keys(message).some(key => !["type", "id", "event", "requestId", "expectedRevision", "attempt"].includes(key))
        || !Number.isSafeInteger(message.requestId) || (message.requestId as number) <= 0
        || !Number.isSafeInteger(message.expectedRevision) || (message.expectedRevision as number) < 0
        || !Number.isSafeInteger(message.attempt) || (message.attempt as number) < 1) {
        throw new Error("Launcher browser helper text continuation request is invalid");
      }
      return { type: "event", id: message.id, event, requestId: message.requestId as number,
        expectedRevision: message.expectedRevision as number, attempt: message.attempt as number };
    }
    if (event === "luna_checkpoint") {
      if (typeof message.answerHash !== "string" || !/^[a-f0-9]{64}$/.test(message.answerHash)) {
        throw new Error("Launcher browser helper Luna checkpoint answer hash is invalid");
      }
      return {
        type: "event",
        id: message.id,
        event,
        checkpoint: parseChatGptLunaCheckpoint(message.checkpoint),
        answerHash: message.answerHash,
      };
    }
    const text = message.text;
    const continuation = message.continuation;
    if (event === "prepared_selected") {
      if (typeof message.reused !== "boolean") {
        throw new Error("Launcher browser helper prompt selection is invalid");
      }
      return { type: "event", id: message.id, event, reused: message.reused };
    }
    if (!["heartbeat", "send_activated", "submitted", "response_completed", "reasoning", "commentary", "text"].includes(String(event))) {
      throw new Error("Launcher browser helper emitted an unknown event");
    }
    if (text !== undefined && typeof text !== "string") {
      throw new Error("Launcher browser helper event text is invalid");
    }
    if (continuation !== undefined && typeof continuation !== "boolean") {
      throw new Error("Launcher browser helper continuation flag is invalid");
    }
    return {
      type: "event",
      id: message.id,
      event: event as "heartbeat" | "send_activated" | "submitted" | "response_completed" | "reasoning" | "commentary" | "text",
      ...(text !== undefined ? { text: text as string } : {}),
      ...(continuation !== undefined ? { continuation: continuation as boolean } : {}),
    };
  }
  if (message.type === "result") {
    const text = message.text;
    if (typeof text !== "string") {
      throw new Error("Launcher browser helper result text is invalid");
    }
    return { type: "result", id: message.id, text };
  }
  if (message.type === "incomplete") {
    if (Object.keys(message).some(key => !["type", "id", "text", "reason", "continuationCount", "message"].includes(key))
      || typeof message.text !== "string"
      || (message.reason !== "max_output_tokens" && message.reason !== "continuation_failed")
      || !Number.isInteger(message.continuationCount)
      || (message.continuationCount as number) < 0 || (message.continuationCount as number) > 2
      || typeof message.message !== "string" || !message.message) {
      throw new Error("Launcher browser helper incomplete payload is invalid");
    }
    return {
      type: "incomplete", id: message.id, text: message.text, reason: message.reason,
      continuationCount: message.continuationCount as number, message: message.message,
    };
  }
  if (message.type === "error") {
    const errorMessage = message.message;
    const errorName = message.name;
    const status = message.status;
    const errorType = message.errorType;
    const code = message.code;
    const retryable = message.retryable;
    const structured = status !== undefined
      || errorType !== undefined
      || code !== undefined
      || retryable !== undefined;
    if (typeof errorMessage !== "string"
      || (message.mcpRemote !== undefined && !validMcpRemoteFailure(message.mcpRemote))
      || (errorName !== undefined && typeof errorName !== "string")
      || (message.diagnosticRef !== undefined && (typeof message.diagnosticRef !== "string"
        || !/^diag-[a-f0-9]{24}$/.test(message.diagnosticRef)))
      || (structured && (
        !Number.isInteger(status)
        || (status as number) < 400
        || (status as number) > 599
        || typeof errorType !== "string"
        || !errorType
        || typeof code !== "string"
        || !code
        || typeof retryable !== "boolean"
      ))) {
      throw new Error("Launcher browser helper error payload is invalid");
    }
    return {
      type: "error",
      id: message.id,
      message: errorMessage,
      ...(validMcpRemoteFailure(message.mcpRemote) ? { mcpRemote: message.mcpRemote } : {}),
      ...(typeof message.diagnosticRef === "string" ? { diagnosticRef: message.diagnosticRef } : {}),
      ...(parseInterruption(message.interruption) ? { interruption: parseInterruption(message.interruption) } : {}),
      ...(errorName !== undefined ? { name: errorName as string } : {}),
      ...(structured ? {
        status: status as number,
        errorType: errorType as string,
        code: code as string,
        retryable: retryable as boolean,
      } : {}),
    };
  }
  throw new Error("Launcher browser helper emitted an unknown message type");
}

export class LauncherBrowserHelperClient {
  private child?: ChildProcessWithoutNullStreams;
  private childDrain?: Promise<void>;
  private ready?: Promise<void>;
  private readyResolve?: () => void;
  private readyReject?: (error: Error) => void;
  private readonly pending = new Map<string, PendingTurn>();
  private helperFeatures = new Set<string>();

  constructor(private readonly config: ResolvedBrowserConfig) {}

  /**
   * The helper that shipped with this daemon, when one sits beside its own entrypoint.
   *
   * The launcher advertises the helper inside its application bundle while the daemon runs from a
   * versioned runtime directory, so the two sides update independently and can disagree about the
   * protocol. Preferring the sibling keeps daemon and helper on the same build by construction;
   * anything else — a source checkout, an unbundled entrypoint — falls back to the advertised path.
   */
  private bundledHelperScript(): string | undefined {
    const entrypoint = process.argv[1];
    // Only the packaged runtime layout is claimed: the bundle builder emits cli.js and
    // browser-helper.cjs into one directory. Matching on that entrypoint name keeps a source
    // checkout, or any other launch shape, on the launcher-advertised helper rather than adopting
    // an unrelated sibling that merely shares a filename.
    if (typeof entrypoint !== "string" || basename(entrypoint) !== "cli.js") return undefined;
    const sibling = join(dirname(entrypoint), "browser-helper.cjs");
    return existsSync(sibling) ? sibling : undefined;
  }

  async run(turn: BrowserTurn): Promise<string> {
    if (turn.abortSignal?.aborted) throw new DOMException("ChatGPT web turn aborted", "AbortError");
    await this.ensureChild();
    if (turn.attachmentTimeoutMs !== undefined && turn.attachmentTimeoutMs !== 120_000
      && !this.helperFeatures.has("attachment-timeout")) {
      throw new Error("Restart the updated browser helper to apply attachment waiting settings");
    }
    if (turn.abortSignal?.aborted) throw new DOMException("ChatGPT web turn aborted", "AbortError");
    if (turn.externalProgress && !this.helperFeatures.has("tool-boundary-ack")) {
      throw new Error(
        "Launcher browser helper does not support causal Codex tool-boundary acknowledgement; update or restart the launcher",
      );
    }
    if ((turn.externalProgress || turn.nativeToolDefinitions) && !this.helperFeatures.has("browser-reply-fence")) {
      throw new Error(
        "Launcher browser helper does not support the MCP completion fence; update or restart the launcher",
      );
    }
    return await new Promise<string>((resolveResult, rejectResult) => {
        if (this.pending.has(turn.traceId)) {
          rejectResult(new Error(`Duplicate launcher browser turn: ${turn.traceId}`));
          return;
        }
        const pending: PendingTurn = { turn, resolve: resolveResult, reject: rejectResult, context: { ...correlationContext(), traceId: turn.traceId } };
        this.pending.set(turn.traceId, pending);
        if (turn.abortSignal) {
          const abortListener = () => {
            const interruption = observeInterruption(pending, "helper_local_abort", pending.context,
              readInterruption(turn.abortSignal) ?? readInterruption(turn.abortSignal?.reason));
            diagnosticEvent("info", "browser.helper_abort_requested", { ...pending.context, interruption,
              cancelSource: "local_signal", dispatched: pending.sent === true,
              error: diagnosticError(turn.abortSignal?.reason) });
            if (!pending.sent) {
              this.finishWithError(
                turn.traceId,
                new DOMException("ChatGPT web turn aborted", "AbortError"),
              );
              return;
            }
            if (this.child && (this.child.exitCode != null || this.child.signalCode != null)) {
              // The process is gone but its final frame may still be draining. A user abort is
              // immediate; deliberate compaction retirement must preserve that real outcome.
              if (!(turn.abortSignal?.reason instanceof ChatGptCompactionHandoffAccepted)) {
                this.finishWithError(turn.traceId, new DOMException("ChatGPT web turn aborted", "AbortError"));
              }
              return;
            }
            void this.send({
              type: "abort",
              id: turn.traceId,
              interruption,
              ...(turn.abortSignal?.reason instanceof ChatGptCompactionHandoffAccepted
                ? { reason: "compaction_handoff_accepted" }
                : {}),
            }).catch(error => {
              this.finishWithError(
                turn.traceId,
                error instanceof Error ? error : new Error(String(error)),
              );
            });
          };
          pending.abortListener = abortListener;
          turn.abortSignal.addEventListener("abort", abortListener, { once: true });
          if (turn.abortSignal.aborted) {
            abortListener();
            return;
          }
        }
        // Setting this before the synchronous write call makes an abort either prevent dispatch or
        // queue an `abort` after the `run` frame; it can never overtake the run frame in the pipe.
        pending.sent = true;
        const progressForwarding = new AbortController();
        pending.progressForwarding = progressForwarding;
        void this.send({
          type: "run",
          id: turn.traceId,
          diagnostics: pending.context,
          config: {
            appName: this.config.appName,
            browserHostDescriptorPath: this.config.browserHostDescriptorPath!,
            browserDiagnosticsPath: this.config.browserDiagnosticsPath,
            turnTimeoutMs: this.config.turnTimeoutMs,
            autoApproveToolCalls: this.config.autoApproveToolCalls,
            useSavedChats: this.config.useSavedChats,
          },
          turn: {
            traceId: turn.traceId,
            ...(turn.textDelivery ? { textDelivery: turn.textDelivery } : {}),
            ...(turn.uiLanguage ? { uiLanguage: turn.uiLanguage } : {}),
            ...(turn.attachmentTimeoutMs !== undefined ? { attachmentTimeoutMs: turn.attachmentTimeoutMs } : {}),
            ...(turn.queueTicket ? { queueTicket: turn.queueTicket } : {}),
            modelId: turn.modelId,
            reasoning: turn.reasoning,
            usagePurpose: turn.usagePurpose,
            ...(turn.modelFamily ? { modelFamily: turn.modelFamily } : {}),
            capabilities: turn.capabilities,
            ...(turn.nativeToolDefinitions ? { nativeToolDefinitions: turn.nativeToolDefinitions } : {}),
            ...(turn.replyConfirmation ? { replyConfirmation: turn.replyConfirmation } : {}),
            ...(turn.nativeConnector ? { nativeConnector: true } : {}),
            ...(turn.prepareResume ? { resumeAvailable: true } : {}),
            ...(turn.retainConversation ? { retainConversation: true } : {}),
            ...(turn.requireRetainedConversation ? { requireRetainedConversation: true } : {}),
            ...(turn.conversationKey ? { conversationKey: turn.conversationKey } : {}),
            ...(turn.savedChat ? { savedChat: turn.savedChat } : {}),
            ...(turn.compaction ? { compaction: true } : {}),
            ...(turn.captureLunaCheckpoint ? { captureLunaCheckpoint: true } : {}),
            ...(turn.externalProgress ? { externalProgress: true } : {}),
            ...(turn.completionFence?.reserveTextContinuation && this.helperFeatures.has(TEXT_CONTINUATION_FEATURE)
              ? { textContinuation: true } : {}),
          },
        })
          // Only mirror once the run frame is on the wire, so the helper never sees progress for a
          // turn it has not been told about and cannot accumulate state for unknown ids.
          .then(() => {
            if (!progressForwarding.signal.aborted) this.forwardProgress(turn, progressForwarding.signal);
          })
          .catch(error => this.finishWithError(turn.traceId, error instanceof Error ? error : new Error(String(error))));
      });
  }

  async close(): Promise<void> {
    const child = this.child;
    this.child = undefined;
    this.childDrain = undefined;
    this.ready = undefined;
    this.readyResolve = undefined;
    this.readyReject = undefined;
    for (const id of [...this.pending.keys()]) {
      const pending = this.pending.get(id)!;
      const error = new DOMException("Launcher browser helper is closing", "AbortError");
      attachInterruption(error, observeInterruption(pending, "helper_shutdown_requested", { ...pending.context, helperPid: child?.pid }));
      this.finishWithError(id, error);
    }
    if (!child) return;
    await this.sendTo(child, { type: "shutdown" }).catch(() => {});
    await operationStage("cleanup", () => this.terminateChild(child, 120_000));
  }

  private async ensureChild(): Promise<void> {
    if (this.child && (this.child.exitCode !== null || this.child.signalCode !== null)) await this.childDrain;
    if (this.child
      && !this.child.killed
      && this.child.exitCode === null
      && this.child.signalCode === null
      && this.ready) {
      return this.ready;
    }
    const descriptor = readLauncherBrowserHostDescriptor(this.config.browserHostDescriptorPath!);
    const child = spawn(
      descriptor.helper.executable,
      [this.config.browserHelperScriptPath ?? this.bundledHelperScript() ?? descriptor.helper.script],
      {
        env: {
          ...process.env,
          ELECTRON_RUN_AS_NODE: "1",
          WEB2HARNESS_BROWSER_HELPER_PROCESS: "1",
        },
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      },
    );
    this.child = child;
    let drained!: () => void;
    this.childDrain = new Promise<void>(resolve => { drained = resolve; });
    this.ready = new Promise<void>((resolveReady, rejectReady) => {
      this.readyResolve = resolveReady;
      this.readyReject = rejectReady;
    });
    const output = createInterface({ input: child.stdout });
    output.on("line", line => this.handleLine(child, line));
    const errors = createInterface({ input: child.stderr });
    errors.on("line", line => console.info(line.startsWith(DIAGNOSTIC_PREFIX) ? line : `[chatgpt-web-helper] ${line}`));
    for (const [channel, stream] of [["protocol", child.stdout], ["diagnostic", child.stderr]] as const) {
      stream.once("end", () => diagnosticEvent("info", "browser.helper_pipe_closed", {
        channel, helperPid: child.pid, exitCode: child.exitCode, signal: child.signalCode,
        pendingCount: this.child === child ? this.pending.size : 0, owned: this.child === child,
      }));
    }
    const failChild = (error: Error) => {
      const owned = this.child === child;
      this.handleExit(child, error);
      if (owned && Number.isInteger(child.pid) && child.exitCode === null && child.signalCode === null) {
        void this.terminateChild(child, 0).catch(cleanupError => {
          console.error(
            `[chatgpt-web-helper] process-error cleanup failed: ${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}`,
          );
        });
      }
    };
    child.once("error", failChild);
    child.stdin.once("error", error => {
      const failure = new Error(`Launcher browser helper input failed: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
      observeInterruption(failure, "helper_input_failure", { helperPid: child.pid, error: diagnosticError(error) });
      failChild(failure);
    });
    let exitDrainTimer: ReturnType<typeof setTimeout> | undefined;
    let exitSettled = false;
    const finishExit = (error: Error): void => {
      if (exitSettled) return;
      exitSettled = true;
      if (exitDrainTimer) clearTimeout(exitDrainTimer);
      this.handleExit(child, error);
      drained();
    };
    child.once("exit", (code, signal) => {
      diagnosticEvent("info", "browser.helper_process_exit", { helperPid: child.pid, exitCode: code, signal, owned: this.child === child });
      // Node emits exit before stdout has necessarily delivered its last complete line.
      // Keep ownership until close; inherited/stuck pipes cannot hold requests indefinitely.
      exitDrainTimer = setTimeout(() => {
        finishExit(new Error("Launcher browser helper exited before its output drained (stdio drain timeout)"));
        output.close();
        errors.close();
        child.stdout.destroy();
        child.stderr.destroy();
      }, 5_000);
    });
    child.once("close", (code, signal) => {
      finishExit(new Error(`Launcher browser helper exited ${signal ? `from signal ${signal}` : `with status ${code ?? 1}`}`));
    });
    const timer = setTimeout(() => {
      if (this.child === child) this.readyReject?.(new Error("Launcher browser helper did not become ready"));
    }, 30_000);
    try {
      await this.ready;
    } catch (error) {
      if (this.child === child) {
        this.child = undefined;
        this.ready = undefined;
        this.readyResolve = undefined;
        this.readyReject = undefined;
      }
      try {
        await this.terminateChild(child, 500);
      } catch (cleanupError) {
        const primary = error instanceof Error ? error.message : String(error);
        const cleanup = cleanupError instanceof Error ? cleanupError.message : String(cleanupError);
        throw new Error(`${primary}; launcher browser helper cleanup failed: ${cleanup}`);
      }
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  private handleLine(child: ChildProcessWithoutNullStreams, line: string): void {
    if (this.child !== child) return;
    let message: HelperMessage;
    try { message = parseHelperMessage(line); }
    catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      this.handleExit(child, new Error(`Launcher browser helper emitted invalid protocol data: ${detail}`));
      void this.terminateChild(child, 0).catch(error => {
        console.error(`[chatgpt-web-helper] invalid-protocol cleanup failed: ${error instanceof Error ? error.message : String(error)}`);
      });
      return;
    }
    if (message.type === "ready") {
      // Optional frames are sent only when the helper advertises support for them.
      this.helperFeatures = new Set(message.features ?? []);
      this.readyResolve?.();
      this.readyResolve = undefined;
      this.readyReject = undefined;
      return;
    }
    const pending = this.pending.get(message.id);
    if (!pending) return;
    if (message.type === "event") {
      if (message.event === "heartbeat") pending.turn.onHeartbeat?.();
      else if (message.event === "tool_batch_observed") {
        const progress = pending.turn.externalProgress;
        if (!progress) {
          this.abortWithLocalFailure(
            message.id,
            new Error("Launcher browser helper observed a tool boundary for a turn without progress transport"),
            pending,
          );
          return;
        }
        void progress.acknowledgeToolBatch(message.revision).catch(error => this.abortWithLocalFailure(
          message.id,
          error instanceof Error ? error : new Error(String(error)),
          pending,
        ));
      }
      else if (message.event === "completion_fence_begin") {
        const fence = pending.turn.completionFence;
        if (!fence) {
          this.abortWithLocalFailure(
            message.id,
            new Error("Launcher browser helper requested a completion fence for an unfenced turn"),
            pending,
          );
          return;
        }
        void fence.begin().then(result => {
          if (this.pending.get(message.id) !== pending || pending.localFailure || pending.turn.abortSignal?.aborted) return;
          return this.send({
            type: "completion_fence_begin_ack",
            id: message.id,
            requestId: message.requestId,
            result,
          });
        }).catch(error => this.abortWithLocalFailure(
          message.id,
          error instanceof Error ? error : new Error(String(error)),
          pending,
        ));
      }
      else if (message.event === "text_continuation_reserve") {
        const fence = pending.turn.completionFence;
        void Promise.resolve().then(() => {
          if (this.pending.get(message.id) !== pending || pending.localFailure || pending.turn.abortSignal?.aborted) return;
          return this.helperFeatures.has(TEXT_CONTINUATION_FEATURE) && fence?.reserveTextContinuation
            ? fence.reserveTextContinuation(message.expectedRevision, message.attempt)
            : { state: "denied", reason: "unsupported" } as const;
        }).then(result => {
          if (this.pending.get(message.id) !== pending || pending.localFailure || pending.turn.abortSignal?.aborted) return;
          if (!isTextContinuationReservation(result)) throw new Error("Invalid daemon text continuation reservation");
          return this.send({ type: "text_continuation_reserve_ack", id: message.id, requestId: message.requestId, result });
        }).catch(error => this.abortWithLocalFailure(message.id,
          error instanceof Error ? error : new Error(String(error)), pending));
      }
      else if (message.event === "completion_fence_commit") {
        const fence = pending.turn.completionFence;
        if (!fence) {
          this.abortWithLocalFailure(
            message.id,
            new Error("Launcher browser helper requested a completion fence for an unfenced turn"),
            pending,
          );
          return;
        }
        void fence.commit(message.revision, message.browserReply, message.reservationId).then(result => {
          if (this.pending.get(message.id) !== pending || pending.localFailure || pending.turn.abortSignal?.aborted) return;
          return this.send({
            type: "completion_fence_commit_ack",
            id: message.id,
            requestId: message.requestId,
            result,
          });
        }).catch(error => this.abortWithLocalFailure(
          message.id,
          error instanceof Error ? error : new Error(String(error)),
          pending,
        ));
      }
      else if (message.event === "send_activated") {
        void Promise.resolve().then(() => pending.turn.onSendActivated?.()).then(() => {
          if (this.pending.get(message.id) !== pending) return;
          return this.send({ type: "send_activation_ack", id: message.id });
        }).catch(error => this.abortWithLocalFailure(
          message.id,
          error instanceof Error ? error : new Error(String(error)),
          pending,
        ));
      }
      else if (message.event === "submitted") pending.turn.onSubmitted?.();
      else if (message.event === "response_completed") void Promise.resolve().then(() => pending.turn.onResponseCompleted?.()).catch(error => this.abortWithLocalFailure(message.id, error instanceof Error ? error : new Error(String(error)), pending));
      else if (message.event === "prepared_selected") {
        const prepare = message.reused ? pending.turn.prepareResume : pending.turn.prepare;
        void Promise.resolve().then(() => prepare?.()).then(prepared => {
          if (!prepared) throw new Error("Launcher browser helper selected an unavailable continuation prompt");
          if (this.pending.get(message.id) !== pending) {
            prepared.release();
            return;
          }
          pending.prepared = prepared;
          if (prepared.handoffBinding && !this.helperFeatures.has("mcp-delivery-observation")) {
            throw new Error("Restart the runtime and browser helper together to enable MCP delivery observation");
          }
          validateContextFile(prepared.contextFile);
          validateInputFiles(prepared.files);
          if (prepared.files?.length && !this.helperFeatures.has("input-files")) {
            throw new Error("Launcher browser helper does not support input files; update or restart the launcher");
          }
          if (prepared.contextFile && !this.helperFeatures.has("context-file")) {
            throw new Error("Launcher browser helper does not support context files; update or restart the launcher");
          }
          if (prepared.skillFiles?.length && !this.helperFeatures.has("skill-attachments")) {
            throw new Error("Launcher browser helper does not support skill attachments; update or restart the launcher");
          }
          if (prepared.stages?.length && !this.helperFeatures.has("staged-context")) {
            throw new Error("Launcher browser helper does not support staged context; update or restart the launcher");
          }
          return Promise.resolve(pending.turn.onPreparedSelected?.(message.reused)).then(() => {
            if (this.pending.get(message.id) !== pending) return;
            return this.send({
              type: "prepared_selected_ack",
              id: message.id,
              prepared: {
                text: prepared.text,
                ...(prepared.handoffBinding ? { handoffBinding: prepared.handoffBinding } : {}),
                images: prepared.images,
                ...(prepared.files ? { files: prepared.files } : {}),
                ...(prepared.skillFiles ? { skillFiles: prepared.skillFiles } : {}),
                ...(prepared.contextFile ? { contextFile: prepared.contextFile } : {}),
                ...(prepared.stages ? { stages: prepared.stages } : {}),
                ...(prepared.trimmedCompactionMessages !== undefined
                  ? { trimmedCompactionMessages: prepared.trimmedCompactionMessages }
                  : {}),
              } satisfies CompiledChatGptWebPrompt,
            });
          });
        }).catch(error => this.abortWithLocalFailure(
          message.id,
          error instanceof Error ? error : new Error(String(error)),
          pending,
        ));
      }
      else if (message.event === "luna_checkpoint") {
        if (!pending.turn.captureLunaCheckpoint || !pending.turn.onLunaCheckpoint) {
          this.finishWithError(message.id, new Error("Launcher browser helper emitted an unexpected Luna checkpoint"));
          return;
        }
        pending.turn.onLunaCheckpoint({ checkpoint: message.checkpoint, answerHash: message.answerHash });
      }
      else if (message.event === "reasoning" && message.text) {
        pending.turn.onReasoningSummary?.(message.text, message.continuation === true);
      }
      else if (message.event === "commentary" && message.text) pending.turn.onCommentary?.(message.text, message.continuation === true);
      else if (message.event === "text" && message.text) pending.turn.onTextDelta(message.text);
      return;
    }
    if (message.type === "result") {
      this.finish(message.id);
      if (pending.localFailure) pending.reject(pending.localFailure);
      else pending.resolve(message.text);
    } else if (message.type === "incomplete") {
      const incomplete = new ChatGptIncompleteResponse(
        message.text, message.reason, message.continuationCount, pending.turn.uiLanguage,
      );
      incomplete.message = message.message;
      const signal = pending.turn.abortSignal;
      // Accepted compaction retires observation deliberately; it must not turn a real
      // incomplete result into a successful handoff acknowledgement. User cancellation wins.
      const cancelledBySignal = signal?.aborted === true && !(signal.reason instanceof ChatGptCompactionHandoffAccepted);
      const error = pending.localFailure ?? (cancelledBySignal
        ? new DOMException("ChatGPT web turn aborted", "AbortError") : incomplete);
      if (cancelledBySignal) attachInterruption(error,
        readInterruption(pending) ?? readInterruption(signal) ?? readInterruption(signal.reason));
      diagnosticEvent("warning", "browser.helper_incomplete_received", {
        ...pending.context, helperRequestId: message.id, traceId: pending.turn.traceId,
        reason: message.reason, continuationCount: message.continuationCount,
        signalAborted: signal?.aborted === true, localFailure: !!pending.localFailure,
      });
      // Like result/error, this frame is emitted only after the helper worker has settled.
      this.finish(message.id);
      pending.reject(error);
    } else if (message.type === "error") {
      // Legacy AbortError frames have no status fields. During deliberate compaction retirement,
      // preserve their exact message in a structured cancellation so the owner can distinguish
      // its acknowledgement from an unrelated failure (a generic DOMException cannot do that).
      const compactionRetirement = pending.turn.abortSignal?.reason instanceof ChatGptCompactionHandoffAccepted;
      const error = message.status !== undefined || (compactionRetirement && message.name === "AbortError")
        ? new ChatGptWebAdapterError(message.message, {
          status: message.status ?? 499,
          errorType: message.errorType ?? "client_closed_request",
          code: message.code ?? "client_cancelled",
          retryable: message.retryable ?? false,
          mcpRemote: message.mcpRemote,
        })
        : message.name === "AbortError"
          ? new DOMException(message.message, "AbortError")
          : new Error(message.message);
      if (error instanceof ChatGptWebAdapterError && message.name === "AbortError") error.name = "AbortError";
      if (message.diagnosticRef) {
        Object.defineProperty(error, "diagnosticRef", { value: message.diagnosticRef });
      }
      attachInterruption(error, message.interruption ?? (message.name === "AbortError" ? readInterruption(pending) : undefined));
      diagnosticEvent(message.status === 499 || message.name === "AbortError" ? "info" : "error", "browser.helper_error_received", {
        ...pending.context, helperRequestId: message.id, traceId: pending.turn.traceId,
        interruption: readInterruption(error), localInterruption: readInterruption(pending), ...diagnosticError(error),
        signalAborted: pending.turn.abortSignal?.aborted === true, localFailure: !!pending.localFailure,
        cancelSource: pending.localFailure ? "local_protocol" : pending.turn.abortSignal?.aborted ? "local_signal" : "none",
      });
      this.finish(message.id);
      pending.reject(pending.localFailure ?? error);
    }
  }

  private abortWithLocalFailure(id: string, error: Error, pending: PendingTurn): void {
    if (this.pending.get(id) !== pending || pending.localFailure) return;
    pending.localFailure = error;
    const interruption = observeInterruption(pending, "helper_protocol", pending.context);
    attachInterruption(error, interruption);
    diagnosticEvent("warning", "browser.helper_abort_requested", { ...pending.context, interruption,
      cancelSource: "local_protocol", dispatched: pending.sent === true, error: diagnosticError(error) });
    void this.send({ type: "abort", id, interruption }).catch(sendError => {
      if (this.pending.get(id) !== pending) return;
      this.finishWithError(
        id,
        new AggregateError(
          [error, sendError instanceof Error ? sendError : new Error(String(sendError))],
          "Launcher browser helper could not abort after a local protocol failure",
        ),
      );
    });
  }

  /**
   * Mirrors daemon-recorded MCP progress into the helper process for the life of the turn.
   *
   * The browser worker runs out of process, so without this the worker sees no external progress
   * and cancels turns whose tool calls are still completing.
   */
  private forwardProgress(turn: BrowserTurn, stop: AbortSignal): void {
    const progress = turn.externalProgress;
    if (!progress) return;
    if (!this.helperFeatures.has("progress")) {
      console.warn(
        `[chatgpt-web] browser turn ${turn.traceId} runs without an MCP progress mirror:`
        + " the launcher browser helper predates the progress frame",
      );
      return;
    }
    void (async () => {
      let revision = 0;
      while (!stop.aborted) {
        const snapshot = await progress.waitForChange(revision, stop);
        revision = snapshot.revision;
        if (stop.aborted) return;
        await this.send({ type: "progress", id: turn.traceId, snapshot });
      }
    })().catch(error => {
      // Ending, aborting, or losing the helper stops the mirror by design and is not a fault.
      // Anything else leaves the worker on DOM-only health without saying so, which is exactly the
      // silent degradation this transport exists to remove, so it is surfaced rather than dropped.
      if (stop.aborted || (error instanceof DOMException && error.name === "AbortError")) return;
      console.warn(
        `[chatgpt-web] browser turn ${turn.traceId} lost its MCP progress mirror:`
        + ` ${error instanceof Error ? error.message : String(error)}`,
      );
    });
  }

  private finish(id: string): void {
    const pending = this.pending.get(id);
    if (!pending) return;
    if (pending.abortListener && pending.turn.abortSignal) {
      pending.turn.abortSignal.removeEventListener("abort", pending.abortListener);
    }
    pending.progressForwarding?.abort();
    pending.progressForwarding = undefined;
    pending.prepared?.release();
    pending.prepared = undefined;
    this.pending.delete(id);
  }

  private finishWithError(id: string, error: Error): void {
    const pending = this.pending.get(id);
    if (!pending) return;
    this.finish(id);
    pending.reject(error);
  }

  private handleExit(child: ChildProcessWithoutNullStreams, error: Error): void {
    if (this.child !== child) return;
    const interruption = readInterruption(error) ?? observeInterruption(error, "helper_exit", {
      helperPid: child.pid, exitCode: child.exitCode, signal: child.signalCode, error: diagnosticError(error), pendingCount: this.pending.size });
    this.readyReject?.(error);
    this.readyReject = undefined;
    this.readyResolve = undefined;
    this.ready = undefined;
    this.child = undefined;
    this.childDrain = undefined;
    for (const id of [...this.pending.keys()]) {
      const pending = this.pending.get(id);
      if (!pending) continue;
      diagnosticEvent("error", "browser.helper_turn_lost", { ...pending.context, helperPid: child.pid, interruption,
        signalAborted: pending.turn.abortSignal?.aborted === true, error: diagnosticError(error) });
      void notifyLauncherTurn(this.config.browserHostDescriptorPath!, {
        phase: "end",
        traceId: id,
        helperPid: child.pid!,
        status: "failed",
        message: "Launcher browser helper exited before completing the turn",
      }).then(
        () => this.finishWithError(id, pending.localFailure ?? error),
        controlError => this.finishWithError(
          id,
          new AggregateError(
            [pending.localFailure ?? error, controlError instanceof Error ? controlError : new Error(String(controlError))],
            `Launcher browser helper exited and failed to release turn ${id}`,
          ),
        ),
      );
    }
  }

  private async waitForExit(child: ChildProcessWithoutNullStreams, timeoutMs: number): Promise<boolean> {
    if (child.exitCode !== null || child.signalCode !== null) return true;
    return await new Promise<boolean>(resolveExit => {
      let settled = false;
      const finish = (exited: boolean) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        child.off("exit", onExit);
        child.off("close", onExit);
        resolveExit(exited);
      };
      const onExit = () => finish(true);
      const timer = setTimeout(() => finish(false), timeoutMs);
      child.once("exit", onExit);
      child.once("close", onExit);
    });
  }

  private async terminateChild(child: ChildProcessWithoutNullStreams, gracefulTimeoutMs: number): Promise<void> {
    if (child.exitCode !== null || child.signalCode !== null) return;
    child.stdin.end();
    if (await this.waitForExit(child, gracefulTimeoutMs)) return;
    if (!child.kill("SIGTERM") && child.exitCode === null && child.signalCode === null) {
      throw new Error("Launcher browser helper refused termination");
    }
    if (await this.waitForExit(child, 2_000)) return;
    if (!child.kill("SIGKILL") && child.exitCode === null && child.signalCode === null) {
      throw new Error("Launcher browser helper refused forced termination");
    }
    if (!await this.waitForExit(child, 2_000)) {
      throw new Error("Launcher browser helper did not exit after forced termination");
    }
  }

  private send(message: unknown): Promise<void> {
    const child = this.child;
    if (!child
      || child.killed
      || child.exitCode !== null
      || child.signalCode !== null) {
      return Promise.reject(new Error("Launcher browser helper is not running"));
    }
    return this.sendTo(child, message);
  }

  private async sendTo(child: ChildProcessWithoutNullStreams, message: unknown): Promise<void> {
    const encoded = `${JSON.stringify(message)}\n`;
    if (child.stdin.destroyed || child.stdin.writableEnded) {
      throw new Error("Launcher browser helper input is closed");
    }
    await new Promise<void>((resolveWrite, rejectWrite) => {
      child.stdin.write(encoded, error => {
        if (error) rejectWrite(error);
        else resolveWrite();
      });
    });
  }
}
