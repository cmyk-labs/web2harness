import { toolIdentityKey } from "../../../../src/types";
import { expect, test } from "bun:test";
import { rejects } from "node:assert/strict";
import { mock } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BrowserTurn } from "../../../../src/adapters/chatgpt-web/browser/browser-worker";
import { ChatGptBrowserWorker } from "../../../../src/adapters/chatgpt-web/browser/browser-worker";
import { browserHelperError } from "../../../../src/adapters/chatgpt-web/browser/browser-helper-error";
import { CHATGPT_RESPONSE_EXTRACTION_TIMEOUT_MS } from "../../../../src/adapters/chatgpt-web/browser/turn-observation";
import { LauncherBrowserHelperClient } from "../../../../src/adapters/chatgpt-web/browser/launcher-helper-client";
import { ChatGptCompactionHandoffAccepted, ChatGptIncompleteResponse, ChatGptWebAdapterError, chatGptRetainedConversationUnavailableError } from "../../../../src/adapters/chatgpt-web/adapter-error";
import {
  COMPACTION_GENERATION_TIMEOUT_MS,
  COMPACTION_SETTLEMENT_TIMEOUT_MS,
  COMPACTION_OWNER_RELEASE_TIMEOUT_MS,
  cancelAllStructuredCompactions,
  cancelStructuredCompactionNativeTurn,
  cancelStructuredCompactionTrace,
  existingStructuredCompactionRun,
  requestRetainedCompactionHandoff,
  runStructuredCompactionOnce,
  settleActiveCompactionSource,
  settleActiveZeroRiskCompactionSource,
} from "../../../../src/adapters/chatgpt-web/conversation/compaction-handoff";
import { CompactionTransactionStore } from "../../../../src/adapters/chatgpt-web/conversation/compaction-transaction";
import {
  chatGptConversationKey,
  retainedConversationResumeRequest,
} from "../../../../src/adapters/chatgpt-web/conversation/conversation-key";
import {
  chatGptWebExecutionNamespace,
  createChatGptWebAdapter,
} from "../../../../src/adapters/chatgpt-web/adapter";
import { SUMMARY_PREFIX } from "../../../../src/responses/compaction";
import {
  ChatGptTextFeed,
  ChatGptTraceFeed,
  ChatGptTurnSession,
  ChatGptTurnSessions,
  chatGptCompactionSourceExecutionKey,
  chatGptTurnExecutionKey,
  chatGptTurnSessions,
} from "../../../../src/adapters/chatgpt-web/tools/turn-execution";
import {
  callTurnBroker,
  TurnBroker,
  type BrokerToolResult,
} from "../../../../src/adapters/chatgpt-web/tools/turn-broker";
import { defaultBrokerEndpoint } from "../../../../src/config";
import {
  CODEX_ACTIVE_COMPACTION_REQUEST_MARKER,
  structuredCompactionHandoffInstruction,
} from "../../../../src/adapters/chatgpt-web/tools/native-compaction-control";
import type { AdapterEvent, CodexParsedRequest, CodexProviderConfig } from "../../../../src/types";
import { DEFAULT_RUNTIME_PARAMETERS } from "../../../../launcher/shared/runtime-parameters.cjs";

/**
 * These fixtures hand the turn broker a Unix socket under their temp root. macOS puts TMPDIR at
 * /var/folders/<32 chars>/T, which pushes `<root>/runtime/turn-broker.sock` past the 104-byte
 * sun_path limit, and listen() then fails with nothing but "Failed to listen". Root them somewhere
 * short so the socket is bindable.
 */
function shortSocketTempRoot(): string {
  return process.platform === "win32" ? tmpdir() : "/tmp";
}

function request(compaction = false): CodexParsedRequest {
  return {
    modelId: "gpt-5.6-sol",
    stream: true,
    context: {
      messages: [
        { role: "user", content: "Original task", timestamp: 1 },
        { role: "assistant", content: [{ type: "text", text: "Work completed" }], timestamp: 2 },
        { role: "user", content: "Continue with the next step", timestamp: 3 },
      ],
    },
    options: { reasoning: "high" },
    _compactionRequest: compaction,
    _rawBody: {
      input: [{
        type: "message",
        role: "user",
        content: [{ type: "input_text", text: "Continue with the next step" }],
        internal_chat_message_metadata_passthrough: { turn_id: "turn_source" },
      }],
      client_metadata: {
        "x-codex-turn-metadata": JSON.stringify({
          thread_id: "thread_retained_compaction",
          turn_id: compaction ? "turn_compact" : "turn_source",
        }),
      },
    },
  };
}

function controlBinding(instruction: string): { token: string; handoffId: string } {
  const token = instruction.match(/turn_token (control_[a-f0-9]{32})/)?.[1];
  const handoffId = instruction.match(/handoff_id (handoff_[a-f0-9]{32})/)?.[1];
  if (!token || !handoffId) throw new Error(`Missing compaction control binding: ${instruction}`);
  return { token, handoffId };
}

/** Real helper serialization, protocol parsing and terminal reconstruction; no process/browser. */
function helperTerminalError(turn: BrowserTurn, error: Error): Error {
  let received: Error | undefined;
  const child = {};
  const client = Object.assign(Object.create(LauncherBrowserHelperClient.prototype), {
    child,
    pending: new Map([[turn.traceId, {
      turn, context: { traceId: turn.traceId }, reject: (failure: Error) => { received = failure; },
    }]]),
  }) as { handleLine(child: object, line: string): void; pending: Map<string, unknown> };
  client.handleLine(child, JSON.stringify(browserHelperError(turn.traceId, error)));
  expect(client.pending.size).toBe(0);
  expect(received).toBeInstanceOf(Error);
  return received!;
}

test("one browser conversation spans native turns and rotates only at compaction", () => {
  const before = request(false);
  const sameTurn = structuredClone(before);
  (sameTurn._rawBody as { input: unknown[] }).input.push({
    type: "message",
    role: "user",
    content: [{ type: "input_text", text: "Same native turn revision" }],
  });
  const nextTurn = structuredClone(before);
  (nextTurn._rawBody as { client_metadata: Record<string, unknown> }).client_metadata = {
    "x-codex-turn-metadata": JSON.stringify({
      thread_id: "thread_retained_compaction",
      turn_id: "turn_next",
    }),
  };
  const afterCompact = structuredClone(before);
  (afterCompact._rawBody as { input: unknown[] }).input.unshift({
    type: "compaction",
    encrypted_content: "ocx1:checkpoint",
  });

  expect(chatGptConversationKey(sameTurn, "provider")).toBe(chatGptConversationKey(before, "provider"));
  expect(chatGptConversationKey(nextTurn, "provider")).toBe(chatGptConversationKey(before, "provider"));
  expect(chatGptConversationKey(afterCompact, "provider")).not.toBe(chatGptConversationKey(before, "provider"));
  const otherModel = structuredClone(before);
  otherModel.modelId = "chatgpt-web/pro";
  expect(chatGptConversationKey(otherModel, "provider")).not.toBe(chatGptConversationKey(before, "provider"));
  const otherEffort = structuredClone(before);
  otherEffort.options.reasoning = "medium";
  expect(chatGptConversationKey(otherEffort, "provider")).not.toBe(chatGptConversationKey(before, "provider"));
  const otherThread = structuredClone(before);
  (otherThread._rawBody as { client_metadata: Record<string, unknown> }).client_metadata = {
    "x-codex-turn-metadata": JSON.stringify({
      thread_id: "thread_other",
      turn_id: "turn_source",
    }),
  };
  expect(chatGptConversationKey(otherThread, "provider")).not.toBe(chatGptConversationKey(before, "provider"));
  expect(retainedConversationResumeRequest(before)?.context.messages).toEqual([
    { role: "user", content: "Continue with the next step", timestamp: 3 },
  ]);

  const v1Compact = structuredClone(before);
  (v1Compact._rawBody as { input: unknown[] }).input.unshift({
    role: "user",
    content: [{ type: "input_text", text: `${SUMMARY_PREFIX}\ncheckpoint` }],
  });
  expect(chatGptConversationKey(v1Compact, "provider")).not.toBe(chatGptConversationKey(before, "provider"));
});

test("compaction capability is one-shot and structurally bound to its handoff id", async () => {
  const store = new CompactionTransactionStore();
  const transaction = store.begin("trace_compaction", new AbortController().signal);
  expect(() => store.submit(transaction.token, "handoff_wrong", "checkpoint")).toThrow("does not match");
  store.submit(transaction.token, transaction.handoffId, "  exact checkpoint  ");
  await expect(store.wait(transaction.token)).resolves.toBe("exact checkpoint");
  expect(() => store.submit(transaction.token, transaction.handoffId, "again")).toThrow("invalid, expired, or consumed");
  store.close();
});

test("retained compaction provides one exact same-agent control binding", () => {
  const prompt = structuredCompactionHandoffInstruction({
    token: "control_11111111111111111111111111111111",
    handoffId: "handoff_22222222222222222222222222222222",
  });
  expect(prompt).toContain("Automatic Codex context compaction has started.");
  expect(prompt).toContain("Stop ordinary task work");
  expect(prompt).toContain("turn_token control_11111111111111111111111111111111");
  expect(prompt).toContain("wire_name codex.control.compaction_handoff");
  expect(prompt).toContain('"handoff_id":"handoff_22222222222222222222222222222222"');
  expect(prompt).toContain("do not use it with codex_exec, codex_tool_inventory, or any outer Codex tool");
  expect(prompt).toContain("submitted=true");
});

test("an aborted compaction observer cannot consume a submitted but unobserved summary", async () => {
  const store = new CompactionTransactionStore();
  const owner = new AbortController();
  const transaction = store.begin("aborted-compaction-observer", owner.signal);
  store.submit(transaction.token, transaction.handoffId, "not committed");
  const observer = new AbortController();
  const reason = new DOMException("native compaction interrupted", "AbortError");
  observer.abort(reason);
  try {
    await expect(store.wait(transaction.token, observer.signal)).rejects.toBe(reason);
    await expect(store.wait(transaction.token)).rejects.toThrow("invalid, expired, or consumed");
  } finally {
    store.close();
  }
});

for (const [kind, helper] of [
  ["incomplete", false], ["unknown-event", false], ["cancelled", false],
  ["incomplete", true], ["unknown-event", true], ["cancelled", true], ["named-abort", true], ["named-cancellation", true],
] as const) {
  test(`a submitted retained summary cannot hide a later ${kind} browser failure (helper=${helper})`, async () => {
    const sourceRequest = request(false);
    const source = new ChatGptTurnSession({
      mode: "read-only", browser: Promise.resolve("source complete"), physicalSettlement: Promise.resolve(),
      trace: new ChatGptTraceFeed(), text: new ChatGptTextFeed(), usageInput: sourceRequest,
      conversationKey: chatGptConversationKey(sourceRequest, "failed-handoff")!, cancel() {},
    });
    const failure = kind === "incomplete" ? new ChatGptIncompleteResponse("Partial checkpoint")
      : new ChatGptWebAdapterError(kind, { status: kind === "cancelled" || kind === "named-cancellation" ? 499 : 502,
        errorType: kind === "named-cancellation" ? "client_closed_request" : "upstream_error",
        code: kind === "cancelled" || kind === "named-cancellation" ? "client_cancelled" : "response_event_unsupported", retryable: false });
    if (kind === "named-abort" || kind === "named-cancellation") failure.name = "AbortError";
    const store = new CompactionTransactionStore();
    let binding: ReturnType<typeof controlBinding> | undefined;
    const broker = {
      beginCompactionTransaction: async (traceId: string, signal: AbortSignal) => store.begin(traceId, signal),
      waitForCompactionHandoff: (token: string, signal: AbortSignal) => store.wait(token, signal),
      abortCompactionTransaction: (token: string) => store.abort(token),
    } as unknown as TurnBroker;
    const worker = {
      run: async (turn: BrowserTurn) => {
        const prepared = await turn.prepare();
        binding = controlBinding(prepared.text);
        prepared.release();
        const acceptance = new Promise<void>(resolve => turn.abortSignal!.addEventListener("abort", () => resolve(), { once: true }));
        store.submit(binding.token, binding.handoffId, "submitted checkpoint");
        await acceptance;
        throw helper ? helperTerminalError(turn, failure) : failure;
      },
    };
    try {
      await expect(requestRetainedCompactionHandoff(worker as never, request(true), source, broker,
        { localToolsEnabled: true, solAvailable: true, extraHighAvailable: true, proAvailable: true },
        `failed-handoff-${kind}-${helper}`)).rejects.toMatchObject({
          name: failure.name, code: failure.code, message: failure.message,
          ...(failure instanceof ChatGptIncompleteResponse ? { text: failure.text, reason: failure.reason } : {}),
        });
      expect(() => store.submit(binding!.token, binding!.handoffId, "late")).toThrow("invalid, expired, or consumed");
    } finally {
      store.close();
    }
  });
}

test("a failed native compaction is replayed without resending while new native steering can proceed", async () => {
  const namespace = `failure-receipt-${Date.now()}-${Math.random()}`;
  const parsed = request(true);
  const body = parsed._rawBody as { input: Array<Record<string, unknown>> };
  body.input[0]!.id = "msg_failure_source";
  const key = `${namespace}:${chatGptTurnExecutionKey(parsed)}`;
  const owner = { ownerKey: namespace, traceIds: [namespace], nativeThreadId: namespace, nativeTurnId: "turn_compact" };
  const failure = new ChatGptIncompleteResponse("uncommitted partial");
  let starts = 0;
  const failed = runStructuredCompactionOnce(key, owner, async () => { starts += 1; throw failure; });
  await expect(failed).rejects.toBe(failure);
  await Bun.sleep(0); // Physical ownership has retired; the receipt must still remain.
  const replay = runStructuredCompactionOnce(key, owner, async () => { starts += 1; return "duplicate upload"; });
  expect(replay).toBe(failed);
  await expect(replay).rejects.toBe(failure);
  expect(starts).toBe(1);
  body.input.push({
    type: "message", role: "user", id: "msg_new_native_instruction",
    content: [{ type: "input_text", text: "Continue with a shorter summary." }],
    internal_chat_message_metadata_passthrough: { turn_id: "turn_compact" },
  });
  const nextKey = `${namespace}:${chatGptTurnExecutionKey(parsed)}`;
  expect(nextKey).not.toBe(key);
  await expect(runStructuredCompactionOnce(nextKey, owner, async () => { starts += 1; return "new checkpoint"; }))
    .resolves.toBe("new checkpoint");
  expect(starts).toBe(2);
  await expect(existingStructuredCompactionRun(key)).rejects.toBe(failure);
});

test("native interruption that wins before a compaction promise resolves prevents its commit", async () => {
  const key = `late-compaction-success-${Date.now()}-${Math.random()}`;
  const owner = { ownerKey: key, traceIds: [key], nativeThreadId: key, nativeTurnId: key };
  const reason = new DOMException("native interruption wins", "AbortError");
  let finish!: (value: string) => void;
  const pending = runStructuredCompactionOnce(key, owner, () => new Promise<string>(resolve => { finish = resolve; }));
  const verdict = pending.catch(error => error);
  await Bun.sleep(0);
  const cancelled = cancelStructuredCompactionNativeTurn(owner.nativeThreadId, owner.nativeTurnId, reason);
  finish("late summary must not commit");
  expect(await verdict).toBe(reason);
  await cancelled.settlement;
});

test("long-running compaction failures retain their receipt after physical retirement", async () => {
  const originalNow = Date.now;
  const key = `late-failure-receipt-${originalNow()}-${Math.random()}`;
  let now = originalNow();
  Date.now = () => now;
  try {
    const failure = new Error("long compaction failed");
    const failed = runStructuredCompactionOnce(key, { ownerKey: key, traceIds: [key] }, async () => {
      // Legitimate queue/preparation time must not expire the receipt before it exists.
      now += 31 * 60_000;
      throw failure;
    });
    await expect(failed).rejects.toBe(failure);
    await Bun.sleep(0);
    expect(existingStructuredCompactionRun(key)).toBe(failed);
    await expect(existingStructuredCompactionRun(key)).rejects.toBe(failure);
  } finally {
    Date.now = originalNow;
  }
});

test("a compaction control token cannot claim the ordinary Codex tool environment", async () => {
  const root = mkdtempSync(join(shortSocketTempRoot(), "cgw-compaction-capability-"));
  const broker = TurnBroker.forSocket(defaultBrokerEndpoint(root));
  try {
    const transaction = await broker.beginCompactionTransaction("trace_capability", new AbortController().signal);
    await rejects(callTurnBroker(broker.socketPath, {
      method: "claim",
      token: transaction.token,
    }), /turn token is invalid/);
    await callTurnBroker(broker.socketPath, {
      method: "submit_compaction_handoff",
      token: transaction.token,
      handoffId: transaction.handoffId,
      summary: "Bound checkpoint",
    });
    await expect(broker.waitForCompactionHandoff(transaction.token)).resolves.toBe("Bound checkpoint");
  } finally {
    await broker.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("active compaction delivers the current result and converts every later MCP call into the checkpoint request", async () => {
  const root = mkdtempSync(join(shortSocketTempRoot(), "cgw-active-compaction-gate-"));
  const broker = TurnBroker.forSocket(defaultBrokerEndpoint(root));
  try {
    const token = await broker.register({
      cwd: root,
      roots: [root],
      writableRoots: [root],
      sandboxPolicy: { type: "dangerFullAccess" },
      tools: [{
        name: "exec_command",
        description: "Run one command",
        parameters: { type: "object" },
      }],
    // The assertion exercises compaction routing, not expiry. Leave enough lease headroom for
    // Windows named-pipe scheduling under the full parallel test suite.
    }, 30_000, "trace_active_compaction");
    const claimed = await callTurnBroker<{ bindingId: string }>(broker.socketPath, {
      method: "claim",
      token,
    });
    const current = callTurnBroker<BrokerToolResult>(broker.socketPath, {
      method: "invoke",
      bindingId: claimed.bindingId,
      wireName: toolIdentityKey(undefined, "exec_command"),
      arguments: { cmd: "pwd" },
    });
    const [request] = await broker.nextToolBatch(token);
    broker.requestCompaction(token, {
      content: [{ type: "text", text: "compact now" }],
      isError: true,
    });
    broker.completeTool(token, request!.callId, {
      content: [{ type: "text", text: "current result" }],
    });
    // Await pipe I/O before asserting: Bun 1.4.0's promise matcher can re-enter its event loop.
    expect(await current).toMatchObject({
      content: [{ type: "text", text: "current result" }],
    });
    expect(await callTurnBroker(broker.socketPath, {
      method: "invoke",
      bindingId: claimed.bindingId,
      wireName: toolIdentityKey(undefined, "exec_command"),
      arguments: { cmd: "git status --short" },
    })).toMatchObject({
      content: [{ type: "text", text: "compact now" }],
      isError: true,
    });
  } finally {
    await broker.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("active compaction drains an MCP call already queued without an outer Codex waiter", async () => {
  const root = mkdtempSync(join(shortSocketTempRoot(), "cgw-queued-before-compaction-"));
  const broker = TurnBroker.forSocket(defaultBrokerEndpoint(root));
  try {
    const token = await broker.register({
      cwd: root,
      roots: [root],
      writableRoots: [root],
      sandboxPolicy: { type: "dangerFullAccess" },
      tools: [{
        name: "exec_command",
        description: "Run one command",
        parameters: { type: "object" },
      }],
    }, 10_000, "trace_prequeued_compaction");
    const claimed = await callTurnBroker<{ bindingId: string }>(broker.socketPath, {
      method: "claim",
      token,
    });
    const invocation = callTurnBroker<BrokerToolResult>(broker.socketPath, {
      method: "invoke",
      bindingId: claimed.bindingId,
      wireName: toolIdentityKey(undefined, "exec_command"),
      arguments: { cmd: "must-not-run" },
    });
    await Bun.sleep(25);
    const interrupted = broker.requestCompaction(token, {
      content: [{ type: "text", text: "compact instead" }],
      isError: true,
    });
    expect(interrupted).toBe(1);
    expect(await invocation).toMatchObject({
      content: [{ type: "text", text: "compact instead" }],
      isError: true,
    });
    expect(broker.compactionDeliveryCount(token)).toBe(1);
    broker.revoke(token);
    expect(() => broker.compactionDeliveryCount(token)).toThrow("turn capability retired");
  } finally {
    await broker.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test.each(["dom-abort", "worker-reason", "helper-receipt"] as const)(
  "a completed retained agent returns an exact checkpoint and its browser is physically retired (%s)", async receipt => {
  expect(COMPACTION_GENERATION_TIMEOUT_MS).toBe(15 * 60_000);
  expect(COMPACTION_SETTLEMENT_TIMEOUT_MS).toBe(180_000);
  expect(COMPACTION_SETTLEMENT_TIMEOUT_MS).toBeGreaterThan(CHATGPT_RESPONSE_EXTRACTION_TIMEOUT_MS);
  const sourceRequest = request(false);
  sourceRequest._chatgptModelFamily = "6";
  const conversationKey = chatGptConversationKey(sourceRequest, "provider")!;
  const source = new ChatGptTurnSession({
    mode: "read-only",
    browser: Promise.resolve("source complete"),
    physicalSettlement: Promise.resolve(),
    trace: new ChatGptTraceFeed(),
    text: new ChatGptTextFeed(),
    usageInput: sourceRequest,
    conversationKey,
    cancel() {},
  });
  let captured: BrowserTurn | undefined;
  let browserRetired = false;
  let transactionAborted = false;
  let transactionSignal: AbortSignal | undefined;
  const broker = {
    beginCompactionTransaction: async (_traceId: string, signal: AbortSignal) => {
      transactionSignal = signal;
      return {
      token: "control_11111111111111111111111111111111",
      handoffId: "handoff_22222222222222222222222222222222",
      };
    },
    waitForCompactionHandoff: async () => "Retained agent checkpoint",
    abortCompactionTransaction: () => { transactionAborted = true; },
  } as unknown as TurnBroker;
  const worker = {
    run: async (turn: BrowserTurn): Promise<string> => {
      captured = turn;
      expect(turn.modelFamily).toBe("6");
      const prepared = await turn.prepareResume!();
      expect(prepared.text).toContain("wire_name codex.control.compaction_handoff");
      prepared.release();
      return await new Promise<string>((_resolve, reject) => {
        const onAbort = () => {
          browserRetired = true;
          // browser-worker rethrows this reason; the launcher/helper round trip reconstructs it.
          const reason = turn.abortSignal!.reason;
          reject(receipt === "dom-abort" ? new DOMException("retained handoff browser closed", "AbortError")
            : receipt === "helper-receipt" ? helperTerminalError(turn, reason) : reason);
        };
        if (turn.abortSignal?.aborted) onAbort();
        else turn.abortSignal?.addEventListener("abort", onAbort, { once: true });
      });
    },
  };

  await expect(requestRetainedCompactionHandoff(
    worker as never,
    { ...request(true), _chatgptModelFamily: "6" },
    source,
    broker,
    { localToolsEnabled: true, solAvailable: true, extraHighAvailable: true, proAvailable: true },
    "trace_handoff",
  )).resolves.toBe("Retained agent checkpoint");
  expect(captured?.conversationKey).toBe(conversationKey);
  expect(captured?.requireRetainedConversation).toBeTrue();
  expect(captured?.nativeConnector).toBeTrue();
  expect(captured?.capabilities.localToolsEnabled).toBeFalse();
  expect(browserRetired).toBeTrue();
  expect(captured?.abortSignal?.reason).toBeInstanceOf(ChatGptCompactionHandoffAccepted);
  expect(transactionAborted).toBeTrue();
  expect(transactionSignal).toBeInstanceOf(AbortSignal);
});

test("completed retained compaction never treats ordinary assistant text as a handoff", async () => {
  const sourceRequest = request(false);
  const source = new ChatGptTurnSession({
    mode: "read-only",
    browser: Promise.resolve("source complete"),
    physicalSettlement: Promise.resolve(),
    trace: new ChatGptTraceFeed(),
    text: new ChatGptTextFeed(),
    usageInput: sourceRequest,
    conversationKey: chatGptConversationKey(sourceRequest, "provider")!,
    cancel() {},
  });
  const broker = {
    beginCompactionTransaction: async () => ({
      token: "control_11111111111111111111111111111111",
      handoffId: "handoff_22222222222222222222222222222222",
    }),
    waitForCompactionHandoff: async () => { throw new Error("structured handoff missing"); },
    abortCompactionTransaction() {},
  } as unknown as TurnBroker;
  const worker = {
    run: async (turn: BrowserTurn) => { await turn.prepare(); return '{"checkpoint":"must never be parsed"}'; },
  };

  await expect(requestRetainedCompactionHandoff(
    worker as never,
    request(true),
    source,
    broker,
    { localToolsEnabled: true, solAvailable: true, extraHighAvailable: true, proAvailable: true },
    "trace_no_text_fallback",
  )).rejects.toThrow("structured handoff missing");
});

test("retained compaction deadline bounds browser settlement after the control handoff succeeds", async () => {
  let enteredSettlement!: () => void;
  const settlementReady = new Promise<void>(resolve => { enteredSettlement = resolve; });
  const sourceRequest = request(false);
  const source = new ChatGptTurnSession({
    mode: "read-only",
    browser: Promise.resolve("source complete"),
    physicalSettlement: Promise.resolve(),
    trace: new ChatGptTraceFeed(),
    text: new ChatGptTextFeed(),
    usageInput: sourceRequest,
    conversationKey: chatGptConversationKey(sourceRequest, "provider")!,
    cancel() {},
  });
  let transactionAborted = false;
  const broker = {
    beginCompactionTransaction: async () => ({
      token: "control_11111111111111111111111111111111",
      handoffId: "handoff_22222222222222222222222222222222",
    }),
    waitForCompactionHandoff: async () => "Already submitted checkpoint",
    abortCompactionTransaction: () => { transactionAborted = true; },
  } as unknown as TurnBroker;
  const worker = {
    run: async (turn: BrowserTurn) => {
      turn.abortSignal!.addEventListener("abort", enteredSettlement, { once: true });
      await turn.prepare();
      return new Promise<string>(() => {});
    },
  };

  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const pending = requestRetainedCompactionHandoff(
      worker as never, request(true), source, broker,
      { localToolsEnabled: true, solAvailable: true, extraHighAvailable: true, proAvailable: true },
      "trace_deadline",
    );
    const verdict = pending.catch(error => error);
    await settlementReady;
    mock.timers.tick(COMPACTION_SETTLEMENT_TIMEOUT_MS);
    expect((await verdict).message).toBe("ChatGPT compaction settlement timed out after 180000ms");
    expect(transactionAborted).toBeTrue();
  } finally {
    mock.timers.reset();
  }
});

test("retained compaction keeps its transaction through queue, preparation, generation and physical settlement", async () => {
  const parsed = request(true);
  const source = new ChatGptTurnSession({
    mode: "read-only", browser: Promise.resolve("source complete"), physicalSettlement: Promise.resolve(),
    trace: new ChatGptTraceFeed(), text: new ChatGptTextFeed(), usageInput: parsed,
    conversationKey: chatGptConversationKey(parsed, "independent-stages")!, cancel() {},
  });
  const store = new CompactionTransactionStore();
  const broker = {
    beginCompactionTransaction: async (traceId: string, signal: AbortSignal) => store.begin(traceId, signal),
    waitForCompactionHandoff: (token: string, signal: AbortSignal) => store.wait(token, signal),
    abortCompactionTransaction: (token: string) => store.abort(token),
  } as unknown as TurnBroker;
  let physicalSettlement: Promise<void> | undefined;
  const worker = {
    run: async (turn: BrowserTurn): Promise<string> => {
      mock.timers.tick(29 * 60_000);
      turn.onQueueDispatched?.();
      const prepared = await turn.prepare();
      const binding = controlBinding(prepared.text);
      prepared.release();
      mock.timers.tick(6 * 60_000);
      expect(turn.abortSignal!.aborted).toBeFalse();
      await turn.onSubmitted!();
      mock.timers.tick(COMPACTION_GENERATION_TIMEOUT_MS - 1);
      expect(turn.abortSignal!.aborted).toBeFalse();
      const accepted = new Promise<void>(resolve => turn.abortSignal!.addEventListener("abort", () => resolve(), { once: true }));
      store.submit(binding.token, binding.handoffId, "Full independent checkpoint");
      await accepted;
      expect(turn.abortSignal!.reason).toBeInstanceOf(ChatGptCompactionHandoffAccepted);
      mock.timers.tick(COMPACTION_SETTLEMENT_TIMEOUT_MS - 1);
      return "";
    },
  };
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const result = await requestRetainedCompactionHandoff(
      worker as never, parsed, source, broker,
      { localToolsEnabled: true, solAvailable: true, extraHighAvailable: true, proAvailable: true },
      "independent-retained-stages", undefined, settlement => { physicalSettlement = settlement; },
    );
    expect(result).toBe("Full independent checkpoint");
    expect(physicalSettlement).toBeDefined();
    await physicalSettlement;
  } finally {
    store.close();
    mock.timers.reset();
  }
});

test.each([false, true])("retained compaction expires only its current stage and revokes the transaction (response complete=%s)", async completed => {
  const parsed = request(true);
  const source = new ChatGptTurnSession({
    mode: "read-only", browser: Promise.resolve("source complete"), physicalSettlement: Promise.resolve(),
    trace: new ChatGptTraceFeed(), text: new ChatGptTextFeed(), usageInput: parsed,
    conversationKey: chatGptConversationKey(parsed, "missing-handoff")!, cancel() {},
  });
  const store = new CompactionTransactionStore();
  const broker = {
    beginCompactionTransaction: async (traceId: string, signal: AbortSignal) => store.begin(traceId, signal),
    waitForCompactionHandoff: (token: string, signal: AbortSignal) => store.wait(token, signal),
    abortCompactionTransaction: (token: string) => store.abort(token),
  } as unknown as TurnBroker;
  let binding: ReturnType<typeof controlBinding>;
  const worker = {
    run: async (turn: BrowserTurn): Promise<string> => {
      binding = controlBinding((await turn.prepare()).text);
      await turn.onSubmitted!();
      mock.timers.tick(COMPACTION_GENERATION_TIMEOUT_MS - 1);
      // Duplicate submission evidence must not reset the generation deadline.
      await turn.onSubmitted!();
      if (completed) await turn.onResponseCompleted!();
      mock.timers.tick(completed ? COMPACTION_SETTLEMENT_TIMEOUT_MS - 1 : 0);
      expect(turn.abortSignal!.aborted).toBeFalse();
      mock.timers.tick(1);
      expect(turn.abortSignal!.aborted).toBeTrue();
      return "Ordinary text cannot replace the handoff";
    },
  };
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    await expect(requestRetainedCompactionHandoff(
      worker as never, parsed, source, broker,
      { localToolsEnabled: true, solAvailable: true, extraHighAvailable: true, proAvailable: true },
      `missing-handoff-${completed}`,
    )).rejects.toThrow(completed ? "settlement timed out" : "generation timed out");
    expect(() => store.submit(binding!.token, binding!.handoffId, "too late")).toThrow("invalid, expired, or consumed");
  } finally {
    store.close();
    mock.timers.reset();
  }
});

test("a prior compaction owner times out independently without releasing its physical ownership fence", async () => {
  let release!: () => void;
  const physical = new Promise<void>(resolve => { release = resolve; });
  const key = `owner-release-${Date.now()}-${Math.random()}`;
  const owner = { ownerKey: key, traceIds: [key] };
  await runStructuredCompactionOnce(`${key}-first`, owner, async (_signal, retain) => {
    retain(physical);
    return "committed checkpoint";
  });
  let starts = 0;
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const next = runStructuredCompactionOnce(`${key}-next`, owner, async () => { starts += 1; return "next"; });
    const verdict = next.catch(error => error);
    await Promise.resolve();
    mock.timers.tick(COMPACTION_OWNER_RELEASE_TIMEOUT_MS - 1);
    expect(starts).toBe(0);
    mock.timers.tick(1);
    expect((await verdict).message).toContain("prior_owner_release timed out after 120000ms");
    expect(existingStructuredCompactionRun(`${key}-next`)).toBe(next);
    const successor = runStructuredCompactionOnce(`${key}-successor`, owner, async () => { starts += 1; return "successor"; });
    await Promise.resolve();
    expect(starts).toBe(0);
    release();
    expect(await successor).toBe("successor");
    expect(starts).toBe(1);
  } finally {
    release();
    await cancelStructuredCompactionTrace(key, new Error("fixture cleanup"));
    mock.timers.reset();
  }
});

test("a successful exact compaction run remains replayable after its source retires", async () => {
  const key = `exact-retry-${Date.now()}-${Math.random()}`;
  const owner = { ownerKey: `owner-${key}`, traceIds: [`trace-${key}`] };
  let starts = 0;
  const retry = runStructuredCompactionOnce(key, owner, async () => {
    starts += 1;
    return "recovered checkpoint";
  });
  expect(runStructuredCompactionOnce(key, owner, async () => "must not start")).toBe(retry);
  await expect(retry).resolves.toBe("recovered checkpoint");
  await expect(existingStructuredCompactionRun(key)).resolves.toBe("recovered checkpoint");
  expect(starts).toBe(1);
});

test("operator cancellation aborts the shared structured compaction owner", async () => {
  const key = `operator-cancel-${Date.now()}-${Math.random()}`;
  const traceId = `trace-${key}`;
  let aborted = false;
  const run = runStructuredCompactionOnce(
    key,
    { ownerKey: `owner-${key}`, traceIds: [traceId] },
    signal => new Promise<string>((_resolve, reject) => {
      signal.addEventListener("abort", () => {
        aborted = true;
        reject(signal.reason);
      }, { once: true });
    }),
  );
  await Bun.sleep(0);
  expect(await cancelStructuredCompactionTrace(traceId, new Error("operator cancelled"))).toBe(1);
  await expect(run).rejects.toThrow("operator cancelled");
  expect(aborted).toBeTrue();
  expect(existingStructuredCompactionRun(key)).toBe(run);
});

test("native interruption before registration prevents the detached compaction from starting", async () => {
  const key = `interrupt-before-registration-${Date.now()}-${Math.random()}`;
  const owner = {
    ownerKey: `owner-${key}`,
    traceIds: [`trace-${key}`],
    nativeThreadId: `thread-${key}`,
    nativeTurnId: `turn-${key}`,
  };
  const reason = new DOMException("Codex turn interrupted", "AbortError");

  const cancellation = cancelStructuredCompactionNativeTurn(
    owner.nativeThreadId,
    owner.nativeTurnId,
    reason,
  );
  expect(cancellation.cancelled).toBe(0);
  await cancellation.settlement;
  const duplicateCancellation = cancelStructuredCompactionNativeTurn(
    owner.nativeThreadId,
    owner.nativeTurnId,
    new Error("duplicate interrupt must not replace the first reason"),
  );
  expect(duplicateCancellation.cancelled).toBe(0);
  await duplicateCancellation.settlement;
  const unrelatedSettlements: Promise<void>[] = [];
  for (let index = 0; index < 1_025; index += 1) {
    const unrelated = cancelStructuredCompactionNativeTurn(
      `thread-unrelated-${key}-${index}`,
      `turn-unrelated-${key}-${index}`,
      new Error(`unrelated interrupt ${index}`),
    );
    unrelatedSettlements.push(unrelated.settlement);
  }
  await Promise.all(unrelatedSettlements);

  let started = false;
  const run = runStructuredCompactionOnce(key, owner, async () => {
    started = true;
    return "must not start";
  });

  await expect(run).rejects.toBe(reason);
  expect(started).toBeFalse();
  expect(existingStructuredCompactionRun(key)).toBeUndefined();

  let unrelatedStarted = false;
  await expect(runStructuredCompactionOnce(
    `${key}-unrelated`,
    {
      ...owner,
      ownerKey: `${owner.ownerKey}-unrelated`,
      nativeTurnId: `${owner.nativeTurnId}-unrelated`,
    },
    async () => {
      unrelatedStarted = true;
      return "unrelated checkpoint";
    },
  )).resolves.toBe("unrelated checkpoint");
  expect(unrelatedStarted).toBeTrue();
});

test("a completed exact compaction remains replayable after a later native interruption", async () => {
  const key = `completed-before-interrupt-${Date.now()}-${Math.random()}`;
  const owner = {
    ownerKey: `owner-${key}`,
    traceIds: [`trace-${key}`],
    nativeThreadId: `thread-${key}`,
    nativeTurnId: `turn-${key}`,
  };
  const completed = runStructuredCompactionOnce(key, owner, async () => "canonical checkpoint");
  await expect(completed).resolves.toBe("canonical checkpoint");

  const cancellation = cancelStructuredCompactionNativeTurn(
    owner.nativeThreadId,
    owner.nativeTurnId,
    new DOMException("Codex turn interrupted", "AbortError"),
  );
  expect(cancellation.cancelled).toBe(0);
  await cancellation.settlement;

  let restarted = false;
  const replay = runStructuredCompactionOnce(key, owner, async () => {
    restarted = true;
    return "must not replace canonical checkpoint";
  });
  expect(replay).toBe(completed);
  await expect(replay).resolves.toBe("canonical checkpoint");
  expect(restarted).toBeFalse();
});

test("a duplicate native interruption refreshes its lifetime without replacing its reason", async () => {
  const originalNow = Date.now;
  const key = `duplicate-interrupt-refresh-${originalNow()}-${Math.random()}`;
  const initialNow = 1_000_000_000;
  let now = initialNow;
  Date.now = () => now;
  try {
    const owner = {
      ownerKey: `owner-${key}`,
      traceIds: [`trace-${key}`],
      nativeThreadId: `thread-${key}`,
      nativeTurnId: `turn-${key}`,
    };
    const originalReason = new DOMException("first Codex turn interruption", "AbortError");
    cancelStructuredCompactionNativeTurn(owner.nativeThreadId, owner.nativeTurnId, originalReason);

    now = initialNow + (29 * 60_000) + 59_000;
    cancelStructuredCompactionNativeTurn(
      owner.nativeThreadId,
      owner.nativeTurnId,
      new Error("duplicate reason must not become authoritative"),
    );

    now = initialNow + (30 * 60_000) + 1_000;
    let started = false;
    const run = runStructuredCompactionOnce(key, owner, async () => {
      started = true;
      return "must not start";
    });
    await expect(run).rejects.toBe(originalReason);
    expect(started).toBeFalse();
  } finally {
    Date.now = originalNow;
  }
});

test("structured compaction rejects incomplete native interruption identities", () => {
  const reason = new DOMException("Codex turn interrupted", "AbortError");
  expect(() => cancelStructuredCompactionNativeTurn(" ", "turn_valid", reason))
    .toThrow("non-empty native thread and turn ids");
  expect(() => runStructuredCompactionOnce(
    `incomplete-native-owner-${Date.now()}-${Math.random()}`,
    { ownerKey: "incomplete-native-owner", traceIds: [], nativeThreadId: "thread_valid" },
    async () => "must not start",
  )).toThrow("non-empty native thread and turn ids");
});

test("active compaction settles canonical tool results before the separate retained handoff", async () => {
  const completed: Array<{ callId: string; result: BrokerToolResult }> = [];
  const compactionTokens: string[] = [];
  let finishBrowser!: (answer: string) => void;
  const browser = new Promise<string>(resolve => { finishBrowser = resolve; });
  const broker = {
    requestCompaction: (token: string) => { compactionTokens.push(token); return 0; },
    compactionDeliveryCount: () => 0,
    completeTool: async (_token: string, callId: string, result: BrokerToolResult) => {
      completed.push({ callId, result });
      if (callId === "call_two") {
        finishBrowser("Ordinary final after canonical results.");
      }
    },
    revoke() {},
  } as unknown as TurnBroker;
  const source = new ChatGptTurnSession({
    mode: "tools",
    token: Promise.resolve("turn_active"),
    externalProgress: {
      recordToolResult() {},
    } as never,
    browser,
    physicalSettlement: browser.then(() => undefined),
    trace: new ChatGptTraceFeed(),
    text: new ChatGptTextFeed(),
    cancel() {},
  });
  source.setOutstanding([
    { callId: "call_one", wireName: toolIdentityKey(undefined, "exec_command"), freeform: false },
    { callId: "call_two", wireName: toolIdentityKey(undefined, "exec_command"), freeform: false },
  ]);
  const parsed = request(true);
  parsed.context.messages.push(
    { role: "toolResult", toolCallId: "call_one", toolName: "exec_command", content: "one", isError: false, timestamp: 4 },
    { role: "toolResult", toolCallId: "call_two", toolName: "exec_command", content: "two", isError: false, timestamp: 5 },
  );

  await expect(settleActiveCompactionSource(parsed, source, broker)).resolves.toEqual({
    answer: "Ordinary final after canonical results.",
    compactionInstructionDelivered: false,
  });
  expect(compactionTokens).toEqual(["turn_active"]);
  expect(completed.map(entry => entry.callId)).toEqual(["call_one", "call_two"]);
  expect(JSON.stringify(completed[0])).not.toContain(CODEX_ACTIVE_COMPACTION_REQUEST_MARKER);
  expect(JSON.stringify(completed[1])).not.toContain(CODEX_ACTIVE_COMPACTION_REQUEST_MARKER);
  expect(JSON.stringify(completed[1])).not.toContain("codex.control.compaction_handoff");
  expect(completed[1]!.result.content).toEqual([{ type: "text", text: "two" }]);
});

test("active compaction distinguishes a later intercepted tool from an ordinary post-result final", async () => {
  let finishBrowser!: (answer: string) => void;
  const browser = new Promise<string>(resolve => { finishBrowser = resolve; });
  let compactionDeliveries = 0;
  const broker = {
    requestCompaction: () => 0,
    compactionDeliveryCount: () => compactionDeliveries,
    completeTool: async (_token: string, _callId: string, result: BrokerToolResult) => {
      expect(result.content).toEqual([{ type: "text", text: "canonical result" }]);
      compactionDeliveries = 1;
      finishBrowser("Stopped after the bridge rejected a later tool call.");
    },
    revoke() {},
  } as unknown as TurnBroker;
  const source = new ChatGptTurnSession({
    mode: "tools",
    token: Promise.resolve("turn_active_later_tool"),
    externalProgress: { recordToolResult() {} } as never,
    browser,
    physicalSettlement: browser.then(() => undefined),
    trace: new ChatGptTraceFeed(),
    text: new ChatGptTextFeed(),
    cancel() {},
  });
  source.setOutstanding([{
    callId: "call_current",
    wireName: toolIdentityKey(undefined, "exec_command"),
    freeform: false,
  }]);
  const parsed = request(true);
  parsed.context.messages.push({
    role: "toolResult",
    toolCallId: "call_current",
    toolName: "exec_command",
    content: "canonical result",
    isError: false,
    timestamp: 4,
  });

  await expect(settleActiveCompactionSource(parsed, source, broker)).resolves.toEqual({
    answer: "Stopped after the bridge rejected a later tool call.",
    compactionInstructionDelivered: true,
  });
});

test("active compaction waits for an ordinary response with no available tool boundary", async () => {
  const browser = Promise.resolve("The ordinary response reached its terminal boundary.");
  let requested = 0;
  const broker = {
    requestCompaction: () => { requested += 1; return 0; },
    compactionDeliveryCount: () => 0,
    completeTool() { throw new Error("no tool result should be delivered"); },
    revoke() {},
  } as unknown as TurnBroker;
  const source = new ChatGptTurnSession({
    mode: "tools", token: Promise.resolve("turn_active_without_boundary"),
    externalProgress: { recordToolResult() {} } as never,
    browser, physicalSettlement: browser.then(() => undefined),
    trace: new ChatGptTraceFeed(), text: new ChatGptTextFeed(), cancel() {},
  });
  await expect(settleActiveCompactionSource(request(true), source, broker)).resolves.toEqual({
    answer: "The ordinary response reached its terminal boundary.",
    compactionInstructionDelivered: false,
  });
  expect(requested).toBe(1);
});

test("active compaction aborts its source when the shared handoff deadline expires", async () => {
  const controller = new AbortController();
  const deadlineError = new Error("shared compaction deadline expired");
  const browser = new Promise<string>(() => {});
  let cancellations = 0;
  const broker = {
    requestCompaction: () => 0,
    compactionDeliveryCount: () => 0,
    completeTool() { throw new Error("no tool result should be delivered"); },
    revoke() {},
  } as unknown as TurnBroker;
  const source = new ChatGptTurnSession({
    mode: "tools", token: Promise.resolve("turn_active_deadline"),
    externalProgress: { recordToolResult() {} } as never,
    browser, physicalSettlement: browser.then(() => undefined),
    trace: new ChatGptTraceFeed(), text: new ChatGptTextFeed(),
    cancel: () => { cancellations += 1; },
  });
  setTimeout(() => controller.abort(deadlineError), 10);

  await expect(settleActiveCompactionSource(
    request(true),
    source,
    broker,
    controller.signal,
  )).rejects.toThrow("shared compaction deadline expired");
  expect(cancellations).toBe(1);
});

test("Zero Risk active compaction returns through its explicit completion control", async () => {
  const completed: BrokerToolResult[] = [];
  const broker = {
    requestCompaction: () => 0,
    compactionDeliveryCount: () => 0,
    completeTool: async (_token: string, _callId: string, result: BrokerToolResult) => {
      completed.push(result);
    },
    revoke() {},
  } as unknown as TurnBroker;
  const source = new ChatGptTurnSession({
    mode: "tools",
    token: Promise.resolve("turn_active_zero_risk"),
    externalProgress: { recordToolResult() {} } as never,
    manualControl: { surfaceNonce: "n".repeat(24) },
    browser: Promise.resolve("Zero Risk checkpoint"),
    physicalSettlement: Promise.resolve(),
    trace: new ChatGptTraceFeed(),
    text: new ChatGptTextFeed(),
    cancel() {},
  });
  source.setOutstanding([{ callId: "call_one", wireName: toolIdentityKey(undefined, "exec_command"), freeform: false }]);
  const parsed = request(true);
  parsed.context.messages.push({
    role: "toolResult",
    toolCallId: "call_one",
    toolName: "exec_command",
    content: "one",
    isError: false,
    timestamp: 4,
  });

  await expect(settleActiveZeroRiskCompactionSource(parsed, source, broker))
    .resolves.toBe("Zero Risk checkpoint");
  expect(JSON.stringify(completed)).toContain("Return only the complete checkpoint summary to Codex with codex_turn_complete");
  expect(JSON.stringify(completed)).not.toContain("CODEX_ACTIVE_COMPACTION_CHECKPOINT_");
});

test("active compaction interrupts a queued MCP call that Codex never started waiting for", async () => {
  const root = mkdtempSync(join(shortSocketTempRoot(), "cgw-compaction-queued-call-"));
  const broker = TurnBroker.forSocket(defaultBrokerEndpoint(root));
  try {
    const token = await broker.register({
      cwd: root,
      roots: [root],
      writableRoots: [root],
      sandboxPolicy: { type: "dangerFullAccess" },
      tools: [{
        name: "exec_command",
        description: "Run one command",
        parameters: { type: "object" },
      }],
    }, 10_000, "trace_queued_compaction");
    const claimed = await callTurnBroker<{ bindingId: string }>(broker.socketPath, {
      method: "claim",
      token,
    });
    const queuedInvocation = callTurnBroker<BrokerToolResult>(broker.socketPath, {
      method: "invoke",
      bindingId: claimed.bindingId,
      wireName: toolIdentityKey(undefined, "exec_command"),
      arguments: { cmd: "must-not-run" },
    });
    const browser = queuedInvocation.then(result => {
      expect(result.isError).toBeTrue();
      expect(JSON.stringify(result.content)).toContain(CODEX_ACTIVE_COMPACTION_REQUEST_MARKER);
      expect(JSON.stringify(result.content)).toContain("The tool was not executed");
      expect(JSON.stringify(result.content)).not.toContain("codex.control.compaction_handoff");
      return "Stopped for the retained compaction handoff";
    });
    const source = new ChatGptTurnSession({
      mode: "tools",
      token: Promise.resolve(token),
      externalProgress: {
        recordToolResult() {},
      } as never,
      browser,
      physicalSettlement: browser.then(() => undefined),
      trace: new ChatGptTraceFeed(),
      text: new ChatGptTextFeed(),
      retireCapability: () => broker.revoke(token),
      cancel() {},
    });

    await expect(settleActiveCompactionSource(request(true), source, broker)).resolves.toEqual({
      answer: "Stopped for the retained compaction handoff",
      compactionInstructionDelivered: true,
    });
  } finally {
    await broker.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("a later native message waits for the current response and its physical settlement without preempting it", async () => {
  const sessions = new ChatGptTurnSessions();
  let finishClient!: (answer: string) => void;
  let settlePhysical!: () => void;
  const clientOutcome = new Promise<string>(resolve => { finishClient = resolve; });
  const physicalSettlement = new Promise<void>(resolve => { settlePhysical = resolve; });
  let cancellations = 0;
  sessions.getOrCreate("old", () => ({
    mode: "read-only",
    browser: clientOutcome,
    physicalSettlement,
    trace: new ChatGptTraceFeed(),
    text: new ChatGptTextFeed(),
    cancel: () => { cancellations += 1; },
  }), "old_trace", "same_owner");
  let starts = 0;
  const replacement = sessions.getOrCreateAfterOwnerRetirement("new", "same_owner", () => {
    starts += 1;
    return {
      mode: "read-only" as const,
      browser: Promise.resolve("new"),
      physicalSettlement: Promise.resolve(),
      trace: new ChatGptTraceFeed(),
      text: new ChatGptTextFeed(),
      cancel() {},
    };
  });

  await Bun.sleep(0);
  expect(starts).toBe(0);
  expect(cancellations).toBe(0);
  finishClient("old complete");
  await Bun.sleep(0);
  expect(starts).toBe(0);
  settlePhysical();
  await replacement;
  expect(starts).toBe(1);
  expect(cancellations).toBe(0);
  sessions.clear();
});

test("a later native message still waits when logical completion happened before ownership lookup", async () => {
  const sessions = new ChatGptTurnSessions();
  let settlePhysical!: () => void;
  const physicalSettlement = new Promise<void>(resolve => { settlePhysical = resolve; });
  const completed = sessions.getOrCreate("old-completed", () => ({
    mode: "read-only",
    browser: Promise.resolve("logical result"),
    physicalSettlement,
    trace: new ChatGptTraceFeed(),
    text: new ChatGptTextFeed(),
    cancel() {},
  }), "old_trace", "same_owner_after_result");
  await completed.browserOutcome;

  let starts = 0;
  const replacement = sessions.getOrCreateAfterOwnerRetirement(
    "new-after-result",
    "same_owner_after_result",
    () => {
      starts += 1;
      return {
        mode: "read-only" as const,
        browser: Promise.resolve("new"),
        physicalSettlement: Promise.resolve(),
        trace: new ChatGptTraceFeed(),
        text: new ChatGptTextFeed(),
        cancel() {},
      };
    },
  );
  await Bun.sleep(0);
  expect(starts).toBe(0);
  settlePhysical();
  await replacement;
  expect(starts).toBe(1);
  sessions.clear();
});

test("retained conversation release waits for physical settlement", async () => {
  const sessions = new ChatGptTurnSessions();
  let settlePhysical!: () => void;
  const physicalSettlement = new Promise<void>(resolve => { settlePhysical = resolve; });
  let releases = 0;
  sessions.getOrCreate("retained", () => ({
    mode: "read-only",
    browser: Promise.resolve("done"),
    physicalSettlement,
    trace: new ChatGptTraceFeed(),
    text: new ChatGptTextFeed(),
    conversationKey: "a".repeat(64),
    releaseRetainedConversation: async () => { releases += 1; },
    cancel() {},
  }));
  const retirement = sessions.retireConversationAndWait("a".repeat(64));
  await Bun.sleep(0);
  expect(releases).toBe(0);
  settlePhysical();
  expect(await retirement).toBe(1);
  expect(releases).toBe(1);
});

test("a repeated compaction waits for the previous conversation retirement", async () => {
  const sessions = new ChatGptTurnSessions();
  const conversationKey = "c".repeat(64);
  let settlePhysical!: () => void;
  const physicalSettlement = new Promise<void>(resolve => { settlePhysical = resolve; });
  sessions.getOrCreate("retained-repeating", () => ({
    mode: "read-only",
    browser: Promise.resolve("done"),
    physicalSettlement,
    trace: new ChatGptTraceFeed(),
    text: new ChatGptTextFeed(),
    conversationKey,
    releaseRetainedConversation: async () => {},
    cancel() {},
  }));

  const retirement = sessions.retireConversationAndWait(conversationKey);
  let waited = false;
  const nextCompaction = sessions.waitForConversationRetirement(conversationKey).then(() => {
    waited = true;
  });
  await Bun.sleep(0);
  expect(waited).toBeFalse();
  settlePhysical();
  await retirement;
  await nextCompaction;
  expect(waited).toBeTrue();
});

test("retained compaction can close its browser epoch while preserving an ordinary final response", async () => {
  const sessions = new ChatGptTurnSessions();
  const conversationKey = "b".repeat(64);
  const text = new ChatGptTextFeed();
  text.push("ordinary final answer");
  let releases = 0;
  let replacementStarts = 0;
  const source = sessions.getOrCreate("ordinary-final", () => ({
    mode: "read-only",
    browser: Promise.resolve("ordinary final answer"),
    physicalSettlement: Promise.resolve(),
    trace: new ChatGptTraceFeed(),
    text,
    conversationKey,
    releaseRetainedConversation: async () => { releases += 1; },
    cancel() {},
  }));
  await source.browserOutcome;
  await source.physicalSettlement;

  expect(await sessions.retireConversationPreservingFinalResponse(
    conversationKey,
    source,
    "compacted-ordinary-final",
  )).toBe(1);
  expect(releases).toBe(1);
  expect(source.conversationKey()).toBeUndefined();
  expect(sessions.findConversationHead(conversationKey)).toBeUndefined();
  expect(sessions.find("ordinary-final")).toBeUndefined();
  expect(sessions.find("compacted-ordinary-final")).toBe(source);
  expect(sessions.getOrCreate("compacted-ordinary-final", () => {
    replacementStarts += 1;
    throw new Error("the committed final response must be replayed, not replaced");
  })).toBe(source);
  expect(replacementStarts).toBe(0);
  sessions.clear();
});

test("adapter compact returns one same-agent handoff and preserves a pre-existing ordinary final", async () => {
  const root = mkdtempSync(join(shortSocketTempRoot(), "cgw-adapter-retained-compact-"));
  const provider: CodexProviderConfig = {
    adapter: "chatgpt-web",
    baseUrl: `browser://retained-compact-${Date.now()}`,
    chatgptWeb: {
      browserHost: "launcher",
      browserHostDescriptorPath: join(root, "launcher.json"), runtimeParameters: DEFAULT_RUNTIME_PARAMETERS,
      brokerSocketPath: defaultBrokerEndpoint(root),
      appName: "Codex Native DEV",
      localToolsEnabled: true,
      solAvailable: true,
      extraHighAvailable: true, proAvailable: true,
    },
  };
  const broker = TurnBroker.forSocket(provider.chatgptWeb!.brokerSocketPath!);
  const worker = ChatGptBrowserWorker.forProvider(provider);
  const originalRun = worker.run.bind(worker);
  const sourceRequest = request(false);
  const namespace = chatGptWebExecutionNamespace(provider);
  const sourceKey = `${namespace}:${chatGptTurnExecutionKey(sourceRequest)}`;
  const conversationKey = chatGptConversationKey(sourceRequest, namespace)!;
  let releases = 0;
  chatGptTurnSessions.getOrCreate(sourceKey, () => ({
    mode: "read-only",
    browser: Promise.resolve("source complete"),
    physicalSettlement: Promise.resolve(),
    trace: new ChatGptTraceFeed(),
    text: new ChatGptTextFeed(),
    usageInput: sourceRequest,
    conversationKey,
    releaseRetainedConversation: async () => { releases += 1; },
    cancel() {},
  }));
  await chatGptTurnSessions.find(sourceKey)!.browserOutcome;

  (worker as unknown as { run: (turn: BrowserTurn) => Promise<string> }).run = async turn => {
    turn.onQueueDispatched?.();
    const prepared = await turn.prepareResume!();
    const binding = controlBinding(prepared.text);
    expect(turn.nativeConnector).toBeTrue();
    expect(turn.capabilities.localToolsEnabled).toBeFalse();
    prepared.release();
    await callTurnBroker(provider.chatgptWeb!.brokerSocketPath!, {
      method: "submit_compaction_handoff",
      token: binding.token,
      handoffId: binding.handoffId,
      summary: "Adapter retained checkpoint",
    });
    return "Checkpoint submitted through MCP";
  };
  const compact = structuredClone(sourceRequest);
  compact._compactionRequest = true;
  const compactSourceMessage = (compact._rawBody as { input: Array<{
    content: Array<{ type: string; text: string }>;
  }> }).input[0]!;
  compactSourceMessage.content = [{
    type: "input_text",
    text: "Provider-normalized current task revision",
  }];
  (compact._rawBody as { client_metadata: Record<string, unknown> }).client_metadata = {
    "x-codex-turn-metadata": JSON.stringify({
      thread_id: "thread_retained_compaction",
      turn_id: "turn_compact",
    }),
  };
  expect(chatGptConversationKey(compact, namespace)).toBe(conversationKey);
  const compactedSourceKey = `${namespace}:${chatGptCompactionSourceExecutionKey(compact)}`;
  expect(compactedSourceKey).not.toBe(sourceKey);
  const events: AdapterEvent[] = [];
  try {
    await createChatGptWebAdapter(provider).runTurn!(
      compact,
      { headers: new Headers() },
      event => events.push(event),
    );
    const text = events
      .filter((event): event is Extract<AdapterEvent, { type: "text_delta" }> => event.type === "text_delta")
      .map(event => event.text)
      .join("");
    expect(text).toContain("Adapter retained checkpoint");
    expect(text).toContain("CODEX_LATEST_USER_PROMPT_JSON");
    expect(events.at(-1)).toMatchObject({ type: "done", stopReason: "stop", endTurn: true });
    expect(chatGptTurnSessions.find(sourceKey)).toBeUndefined();
    expect(chatGptTurnSessions.find(compactedSourceKey)).toBeDefined();
    expect(chatGptTurnSessions.find(compactedSourceKey)!.conversationKey()).toBeUndefined();
    expect(chatGptTurnSessions.findConversationHead(conversationKey)).toBeUndefined();
    expect(releases).toBe(1);
  } finally {
    (worker as unknown as { run: (turn: BrowserTurn) => Promise<string> }).run = originalRun;
    chatGptTurnSessions.clear();
    await broker.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("a compact HTTP observer can reconnect without sending a second retained-chat message", async () => {
  const root = mkdtempSync(join(shortSocketTempRoot(), "cgw-compact-reconnect-"));
  const provider: CodexProviderConfig = {
    adapter: "chatgpt-web",
    baseUrl: `browser://compact-reconnect-${Date.now()}`,
    chatgptWeb: {
      browserHost: "launcher",
      browserHostDescriptorPath: join(root, "launcher.json"), runtimeParameters: DEFAULT_RUNTIME_PARAMETERS,
      brokerSocketPath: defaultBrokerEndpoint(root),
      appName: "Codex Native DEV",
      localToolsEnabled: true,
      solAvailable: true,
      extraHighAvailable: true, proAvailable: true,
    },
  };
  const broker = TurnBroker.forSocket(provider.chatgptWeb!.brokerSocketPath!);
  const worker = ChatGptBrowserWorker.forProvider(provider);
  const originalRun = worker.run.bind(worker);
  const sourceRequest = request(false);
  const namespace = chatGptWebExecutionNamespace(provider);
  const sourceKey = `${namespace}:${chatGptTurnExecutionKey(sourceRequest)}`;
  const conversationKey = chatGptConversationKey(sourceRequest, namespace)!;
  let releases = 0;
  chatGptTurnSessions.getOrCreate(sourceKey, () => ({
    mode: "read-only",
    browser: Promise.resolve("source complete"),
    physicalSettlement: Promise.resolve(),
    trace: new ChatGptTraceFeed(),
    text: new ChatGptTextFeed(),
    usageInput: sourceRequest,
    conversationKey,
    releaseRetainedConversation: async () => { releases += 1; },
    cancel() {},
  }));
  await chatGptTurnSessions.find(sourceKey)!.browserOutcome;

  let browserMessages = 0;
  let messageStarted!: () => void;
  const started = new Promise<void>(resolve => { messageStarted = resolve; });
  let finishMessage!: () => void;
  const finish = new Promise<void>(resolve => { finishMessage = resolve; });
  (worker as unknown as { run: (turn: BrowserTurn) => Promise<string> }).run = async turn => {
    turn.onQueueDispatched?.();
    browserMessages += 1;
    const prepared = await turn.prepareResume!();
    const binding = controlBinding(prepared.text);
    prepared.release();
    messageStarted();
    await finish;
    await callTurnBroker(provider.chatgptWeb!.brokerSocketPath!, {
      method: "submit_compaction_handoff",
      token: binding.token,
      handoffId: binding.handoffId,
      summary: "Reconnect-safe checkpoint",
    });
    return "Checkpoint submitted through MCP";
  };
  const compact = structuredClone(sourceRequest);
  compact._compactionRequest = true;
  (compact._rawBody as { client_metadata: Record<string, unknown> }).client_metadata = {
    "x-codex-turn-metadata": JSON.stringify({
      thread_id: "thread_retained_compaction",
      turn_id: "turn_compact_reconnect",
    }),
  };
  const adapter = createChatGptWebAdapter(provider);
  const disconnect = new AbortController();
  try {
    const first = adapter.runTurn!(
      compact,
      { headers: new Headers(), abortSignal: disconnect.signal },
      () => {},
    );
    await started;
    disconnect.abort();
    await expect(first).rejects.toMatchObject({ name: "AbortError" });

    const events: AdapterEvent[] = [];
    const reconnect = adapter.runTurn!(
      compact,
      { headers: new Headers() },
      event => events.push(event),
    );
    finishMessage();
    await reconnect;
    expect(browserMessages).toBe(1);
    expect(releases).toBe(1);
    expect(events.some(event => event.type === "text_delta"
      && event.text.includes("Reconnect-safe checkpoint"))).toBeTrue();
    expect(events.at(-1)).toMatchObject({ type: "done", stopReason: "stop", endTurn: true });
  } finally {
    (worker as unknown as { run: (turn: BrowserTurn) => Promise<string> }).run = originalRun;
    chatGptTurnSessions.clear();
    await broker.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test.each([false, true])("structured compact rebuilds canonical context when its retained source is absent (Context files=%s)", async experimentalContextFiles => {
  const root = mkdtempSync(join(shortSocketTempRoot(), "cgw-missing-retained-compact-"));
  const provider: CodexProviderConfig = {
    adapter: "chatgpt-web",
    baseUrl: `browser://missing-retained-${Date.now()}`,
    chatgptWeb: {
      experimentalContextFiles,
      browserHost: "launcher",
      browserHostDescriptorPath: join(root, "launcher.json"), runtimeParameters: DEFAULT_RUNTIME_PARAMETERS,
      brokerSocketPath: defaultBrokerEndpoint(root),
      localToolsEnabled: true,
      solAvailable: true,
      extraHighAvailable: true, proAvailable: true,
    },
  };
  const worker = ChatGptBrowserWorker.forProvider(provider);
  const originalRun = worker.run.bind(worker);
  let browserStarts = 0;
  (worker as unknown as { run: (turn: BrowserTurn) => Promise<string> }).run = async turn => {
    turn.onQueueDispatched?.();
    browserStarts += 1;
    expect(turn.requireRetainedConversation).toBeUndefined();
    expect(turn.conversationKey).toBeUndefined();
    expect(turn.compaction).toBeTrue();
    const prepared = await turn.prepare();
    const contextText = prepared.contextFile?.text ?? prepared.text;
    expect(contextText).toContain("Original task");
    expect(contextText).toContain("Continue with the next step");
    if (experimentalContextFiles) {
      expect(prepared.contextFile).toBeDefined();
      expect(prepared.trimmedCompactionMessages).toBeUndefined();
      const lastRecord = JSON.parse(prepared.contextFile!.text).messages.at(-1);
      expect(lastRecord.content).toBe(compact.context.messages.at(-1)!.content);
    }
    prepared.release();
    return "Fallback checkpoint from canonical Codex context";
  };
  const compact = request(true);
  const events: AdapterEvent[] = [];
  if (experimentalContextFiles) compact.context.messages.at(-1)!.content += "x".repeat(160_000);
  try {
    await createChatGptWebAdapter(provider).runTurn!(
      compact,
      { headers: new Headers() },
      event => events.push(event),
    );
    expect(browserStarts).toBe(1);
    expect(events.some(event => event.type === "text_delta"
      && event.text.includes("Fallback checkpoint from canonical Codex context"))).toBeTrue();
    expect(events.some(event => event.type === "text_delta"
      && event.text.includes("CODEX_LATEST_USER_PROMPT_JSON"))).toBeTrue();
    expect(events.at(-1)).toMatchObject({ type: "done", stopReason: "stop", endTurn: true });
  } finally {
    (worker as unknown as { run: (turn: BrowserTurn) => Promise<string> }).run = originalRun;
    await TurnBroker.forSocket(provider.chatgptWeb!.brokerSocketPath!).close();
    rmSync(root, { recursive: true, force: true });
  }
});

test.each([false, true])("configured fresh compaction waits for cleanup and preserves committed final=%s", async committed => {
  const root = mkdtempSync(join(shortSocketTempRoot(), "cgw-fresh-owner-"));
  const provider: CodexProviderConfig = {
    adapter: "chatgpt-web", baseUrl: `browser://fresh-owner-${root}`,
    chatgptWeb: { browserHost: "launcher", browserHostDescriptorPath: join(root, "launcher.json"), runtimeParameters: DEFAULT_RUNTIME_PARAMETERS,
      brokerSocketPath: defaultBrokerEndpoint(root), localToolsEnabled: true, solAvailable: true,
      experimentalFreshConversationPerTurn: true },
  };
  const compact = request(true);
  const sourceKey = `${chatGptWebExecutionNamespace(provider)}:${chatGptCompactionSourceExecutionKey(compact)}`;
  let finishSource!: (answer: string) => void;
  let releaseSource!: () => void;
  let cancelled = false;
  const cleanup = new Promise<void>(resolve => { releaseSource = resolve; });
  const source = chatGptTurnSessions.getOrCreate(sourceKey, () => ({
    mode: "read-only", browser: new Promise<string>(resolve => { finishSource = resolve; }),
    physicalSettlement: cleanup, trace: new ChatGptTraceFeed(), text: new ChatGptTextFeed(),
    cancel: () => { cancelled = true; finishSource("retired source"); },
  }));
  if (committed) {
    finishSource("committed final");
    await source.browserOutcome;
  }
  const worker = ChatGptBrowserWorker.forProvider(provider);
  const originalRun = worker.run;
  let starts = 0;
  worker.run = async () => { starts += 1; return "Fresh checkpoint"; };
  const events: AdapterEvent[] = [];
  let pending: Promise<void> | undefined;
  try {
    pending = createChatGptWebAdapter(provider).runTurn!(compact, { headers: new Headers() }, event => events.push(event));
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(cancelled).toBe(!committed);
    expect(starts).toBe(0);
    releaseSource();
    await pending;
    expect(starts).toBe(1);
    expect(chatGptTurnSessions.find(sourceKey)).toBe(committed ? source : undefined);
    expect(events.at(-1)).toMatchObject({ type: "done", endTurn: true });
  } finally {
    finishSource("cleanup");
    releaseSource();
    await pending;
    worker.run = originalRun;
    chatGptTurnSessions.clear();
    await TurnBroker.forSocket(provider.chatgptWeb!.brokerSocketPath!).close();
    rmSync(root, { recursive: true, force: true });
  }
});

test.each([
  [false, true, false], [true, true, false], [false, false, true], [false, false, false],
])("fresh compaction preserves phase budgets (fresh=%s, MCP=%s, native=%s)", async (freshConversation, localTools, nativeTools) => {
  const root = mkdtempSync(join(shortSocketTempRoot(), "cgw-phased-fallback-compact-"));
  const provider: CodexProviderConfig = {
    adapter: "chatgpt-web",
    baseUrl: `browser://phased-fallback-${Date.now()}`,
    chatgptWeb: {
      browserHost: "launcher",
      browserHostDescriptorPath: join(root, "launcher.json"), runtimeParameters: DEFAULT_RUNTIME_PARAMETERS,
      brokerSocketPath: defaultBrokerEndpoint(root),
      localToolsEnabled: localTools,
      nativeToolsEnabled: nativeTools,
      solAvailable: true,
      extraHighAvailable: true, proAvailable: true,
      turnTimeoutMs: 40,
      experimentalFreshConversationPerTurn: freshConversation,
    },
  };
  const worker = ChatGptBrowserWorker.forProvider(provider);
  const originalRun = worker.run.bind(worker);
  (worker as unknown as { run: (turn: BrowserTurn) => Promise<string> }).run = async turn => {
    if (localTools) expect(turn.traceId.endsWith(freshConversation ? "_fresh" : "_fallback")).toBeTrue();
    expect(turn.onSubmitted).toBeDefined();
    mock.timers.tick(29 * 60_000);
    expect(turn.abortSignal?.aborted).toBeFalse();
    turn.onQueueDispatched?.();
    mock.timers.tick(6 * 60_000);
    expect(turn.abortSignal?.aborted).toBeFalse();
    turn.onSubmitted!();
    mock.timers.tick(COMPACTION_GENERATION_TIMEOUT_MS - 1);
    expect(turn.abortSignal?.aborted).toBeFalse();
    await turn.onResponseCompleted!();
    mock.timers.tick(COMPACTION_SETTLEMENT_TIMEOUT_MS - 1);
    expect(turn.abortSignal?.aborted).toBeFalse();
    const summary = "Fallback checkpoint after separately bounded phases";
    turn.onTextDelta(summary);
    return summary;
  };
  const events: AdapterEvent[] = [];
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    await createChatGptWebAdapter(provider).runTurn!(
      request(true),
      { headers: new Headers() },
      event => events.push(event),
    );
    expect(events.some(event => event.type === "text_delta"
      && event.text.includes("Fallback checkpoint after separately bounded phases"))).toBeTrue();
    expect(events.at(-1)).toMatchObject({ type: "done", stopReason: "stop", endTurn: true });
  } finally {
    mock.timers.reset();
    (worker as unknown as { run: (turn: BrowserTurn) => Promise<string> }).run = originalRun;
    await TurnBroker.forSocket(provider.chatgptWeb!.brokerSocketPath!).close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("cancel-all waits for physical settlement of a fresh compaction fallback", async () => {
  const root = mkdtempSync(join(shortSocketTempRoot(), "cgw-cancel-fresh-compaction-"));
  const provider: CodexProviderConfig = {
    adapter: "chatgpt-web",
    baseUrl: `browser://cancel-fresh-${Date.now()}`,
    chatgptWeb: {
      browserHost: "launcher",
      browserHostDescriptorPath: join(root, "launcher.json"), runtimeParameters: DEFAULT_RUNTIME_PARAMETERS,
      brokerSocketPath: defaultBrokerEndpoint(root),
      localToolsEnabled: true,
      solAvailable: true,
      extraHighAvailable: true, proAvailable: true,
    },
  };
  const worker = ChatGptBrowserWorker.forProvider(provider);
  const originalRun = worker.run.bind(worker);
  let fallbackStarted!: () => void;
  const fallbackReady = new Promise<void>(resolve => { fallbackStarted = resolve; });
  let releasePhysical!: () => void;
  const physicalSettlement = new Promise<void>(resolve => { releasePhysical = resolve; });
  let cancelObserved = false;
  (worker as unknown as { run: (turn: BrowserTurn) => Promise<string> }).run = async turn => {
    turn.onQueueDispatched?.();
    expect(turn.requireRetainedConversation).toBeUndefined();
    fallbackStarted();
    turn.abortSignal?.addEventListener("abort", () => { cancelObserved = true; }, { once: true });
    await physicalSettlement;
    return "cancelled fallback";
  };

  const adapterRun = createChatGptWebAdapter(provider).runTurn!(
    request(true),
    { headers: new Headers() },
    () => {},
  );
  try {
    await fallbackReady;
    const cancellation = cancelAllStructuredCompactions(new Error("operator cancelled"));
    let cancellationSettled = false;
    void cancellation.then(() => { cancellationSettled = true; });
    await Bun.sleep(10);
    expect(cancelObserved).toBeTrue();
    expect(cancellationSettled).toBeFalse();
    releasePhysical();
    await expect(cancellation).resolves.toBe(1);
    await adapterRun;
  } finally {
    releasePhysical();
    (worker as unknown as { run: (turn: BrowserTurn) => Promise<string> }).run = originalRun;
    await TurnBroker.forSocket(provider.chatgptWeb!.brokerSocketPath!).close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("a timed-out fresh compaction retains its owner and replays failure after helper cleanup", async () => {
  const root = mkdtempSync(join(shortSocketTempRoot(), "cgw-timeout-cleanup-"));
  const provider: CodexProviderConfig = {
    adapter: "chatgpt-web",
    baseUrl: `browser://timeout-cleanup-${Date.now()}`,
    chatgptWeb: {
      browserHost: "launcher",
      browserHostDescriptorPath: join(root, "launcher.json"), runtimeParameters: DEFAULT_RUNTIME_PARAMETERS,
      brokerSocketPath: defaultBrokerEndpoint(root),
      localToolsEnabled: true,
      solAvailable: true,
      extraHighAvailable: true, proAvailable: true,
      turnTimeoutMs: 40,
    },
  };
  const worker = ChatGptBrowserWorker.forProvider(provider);
  const originalRun = worker.run.bind(worker);
  let started!: () => void;
  const ready = new Promise<void>(resolve => { started = resolve; });
  let releasePhysical!: () => void;
  const physicalSettlement = new Promise<void>(resolve => { releasePhysical = resolve; });
  let browserStarts = 0;
  let cancelled = false;
  let fallbackTrace = "";
  (worker as unknown as { run: (turn: BrowserTurn) => Promise<string> }).run = async turn => {
    turn.onQueueDispatched?.();
    browserStarts += 1;
    fallbackTrace = turn.traceId;
    turn.onSubmitted?.();
    started();
    turn.abortSignal!.addEventListener("abort", () => { cancelled = true; }, { once: true });
    await physicalSettlement;
    return "Browser released after cancellation";
  };
  const adapter = createChatGptWebAdapter(provider);
  const events: AdapterEvent[] = [];
  const runs: Promise<void>[] = [];
  const observe = (parsed = request(true)) => {
    const run = adapter.runTurn!(parsed, { headers: new Headers() }, event => events.push(event));
    runs.push(run);
    return run;
  };
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    void observe();
    await ready;
    mock.timers.tick(COMPACTION_GENERATION_TIMEOUT_MS);
    await Bun.sleep(5);
    expect(cancelled).toBeTrue();
    expect(events.filter(event => event.type === "error")).toHaveLength(1);
    await observe();
    let cleanupSettled = false;
    const cleanup = cancelStructuredCompactionTrace(fallbackTrace, new Error("wait for timeout cleanup"))
      .then(count => { cleanupSettled = true; return count; });
    await Bun.sleep(5);
    expect(browserStarts).toBe(1);
    expect(cleanupSettled).toBeFalse();
    releasePhysical();
    expect(await cleanup).toBe(1);
    await Promise.all(runs);
    expect(events.filter(event => event.type === "error")).toHaveLength(2);
    expect(events.some(event => event.type === "done")).toBeFalse();
    await observe();
    expect(browserStarts).toBe(1);
    expect(events.at(-1)).toMatchObject({ type: "error", code: "compaction_handoff_timeout", retryable: false });
    const next = request(true);
    (next._rawBody as { input: unknown[] }).input.push({
      type: "message", role: "user", id: "msg_continue_after_timeout",
      content: [{ type: "input_text", text: "Continue with a shorter checkpoint." }],
      internal_chat_message_metadata_passthrough: { turn_id: "turn_compact" },
    });
    await observe(next);
    expect(browserStarts).toBe(2);
    expect(events.at(-1)).toMatchObject({ type: "done", stopReason: "stop", endTurn: true });
  } finally {
    releasePhysical();
    await Promise.allSettled(runs);
    mock.timers.reset();
    (worker as unknown as { run: (turn: BrowserTurn) => Promise<string> }).run = originalRun;
    await TurnBroker.forSocket(provider.chatgptWeb!.brokerSocketPath!).close();
    rmSync(root, { recursive: true, force: true });
  }
});

test.each([false, true])("structured compact rebuild after retained browser loss preserves rate limit=%s", async rateLimited => {
  const root = mkdtempSync(join(shortSocketTempRoot(), "cgw-stale-retained-compact-"));
  const provider: CodexProviderConfig = {
    adapter: "chatgpt-web",
    baseUrl: `browser://stale-retained-${Date.now()}`,
    chatgptWeb: {
      browserHost: "launcher",
      browserHostDescriptorPath: join(root, "launcher.json"), runtimeParameters: DEFAULT_RUNTIME_PARAMETERS,
      brokerSocketPath: defaultBrokerEndpoint(root),
      localToolsEnabled: true,
      solAvailable: true,
      extraHighAvailable: true, proAvailable: true,
    },
  };
  const worker = ChatGptBrowserWorker.forProvider(provider);
  const originalRun = worker.run.bind(worker);
  const sourceRequest = request(false);
  const namespace = chatGptWebExecutionNamespace(provider);
  const sourceKey = `${namespace}:${chatGptTurnExecutionKey(sourceRequest)}`;
  chatGptTurnSessions.getOrCreate(sourceKey, () => ({
    mode: "read-only",
    browser: Promise.resolve("source complete"),
    physicalSettlement: Promise.resolve(),
    trace: new ChatGptTraceFeed(),
    text: new ChatGptTextFeed(),
    usageInput: sourceRequest,
    conversationKey: chatGptConversationKey(sourceRequest, namespace)!,
    cancel() {},
  }));
  await chatGptTurnSessions.find(sourceKey)!.browserOutcome;

  let browserStarts = 0;
  (worker as unknown as { run: (turn: BrowserTurn) => Promise<string> }).run = async turn => {
    turn.onQueueDispatched?.();
    browserStarts += 1;
    if (turn.requireRetainedConversation) throw chatGptRetainedConversationUnavailableError();
    const prepared = await turn.prepare();
    expect(prepared.text).toContain("Original task");
    prepared.release();
    if (rateLimited) throw new ChatGptWebAdapterError("ChatGPT rate limit: too many requests.", {
      status: 429, errorType: "rate_limit_error", code: "rate_limit_exceeded", retryable: false,
    });
    return "Fallback checkpoint after retained browser loss";
  };
  const events: AdapterEvent[] = [];
  try {
    await createChatGptWebAdapter(provider).runTurn!(
      request(true),
      { headers: new Headers() },
      event => events.push(event),
    );
    expect(browserStarts).toBe(2);
    if (rateLimited) {
      expect(events.at(-1)).toMatchObject({
        type: "error", status: 429, errorType: "rate_limit_error", code: "rate_limit_exceeded",
        retryable: false, message: "ChatGPT rate limit: too many requests.",
      });
      expect(events.some(event => event.type === "done")).toBeFalse();
      return;
    }
    expect(events.some(event => event.type === "text_delta"
      && event.text.includes("Fallback checkpoint after retained browser loss"))).toBeTrue();
    expect(events.at(-1)).toMatchObject({ type: "done", stopReason: "stop", endTurn: true });
  } finally {
    (worker as unknown as { run: (turn: BrowserTurn) => Promise<string> }).run = originalRun;
    chatGptTurnSessions.clear();
    await TurnBroker.forSocket(provider.chatgptWeb!.brokerSocketPath!).close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("a disappeared retained source gives its fresh rebuild an independent generation deadline", async () => {
  const root = mkdtempSync(join(shortSocketTempRoot(), "cgw-stale-retained-deadline-"));
  const provider: CodexProviderConfig = {
    adapter: "chatgpt-web",
    baseUrl: `browser://stale-retained-deadline-${Date.now()}`,
    chatgptWeb: {
      browserHost: "launcher",
      browserHostDescriptorPath: join(root, "launcher.json"), runtimeParameters: DEFAULT_RUNTIME_PARAMETERS,
      brokerSocketPath: defaultBrokerEndpoint(root),
      localToolsEnabled: true,
      solAvailable: true,
      extraHighAvailable: true, proAvailable: true,
      turnTimeoutMs: 25,
    },
  };
  const worker = ChatGptBrowserWorker.forProvider(provider);
  const originalRun = worker.run.bind(worker);
  const sourceRequest = request(false);
  const namespace = chatGptWebExecutionNamespace(provider);
  const sourceKey = `${namespace}:${chatGptTurnExecutionKey(sourceRequest)}`;
  chatGptTurnSessions.getOrCreate(sourceKey, () => ({
    mode: "read-only",
    browser: Promise.resolve("source complete"),
    physicalSettlement: Promise.resolve(),
    trace: new ChatGptTraceFeed(),
    text: new ChatGptTextFeed(),
    usageInput: sourceRequest,
    conversationKey: chatGptConversationKey(sourceRequest, namespace)!,
    cancel() {},
  }));
  await chatGptTurnSessions.find(sourceKey)!.browserOutcome;

  let browserStarts = 0;
  let releaseBrowser: (() => void) | undefined;
  let fallbackTrace = "";
  let started!: () => void;
  const ready = new Promise<void>(resolve => { started = resolve; });
  (worker as unknown as { run: (turn: BrowserTurn) => Promise<string> }).run = async turn => {
    turn.onQueueDispatched?.();
    browserStarts += 1;
    if (turn.requireRetainedConversation) throw chatGptRetainedConversationUnavailableError();
    fallbackTrace = turn.traceId;
    turn.onSubmitted?.();
    started();
    return new Promise<string>(resolve => { releaseBrowser = () => resolve("browser cleanup completed"); });
  };
  const events: AdapterEvent[] = [];
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const pending = createChatGptWebAdapter(provider).runTurn!(
      request(true),
      { headers: new Headers() },
      event => events.push(event),
    );
    await ready;
    mock.timers.tick(COMPACTION_GENERATION_TIMEOUT_MS);
    await pending;
    expect(browserStarts).toBe(2);
    expect(events.at(-1)).toMatchObject({
      type: "error",
      code: "compaction_handoff_timeout",
      retryable: false,
      message: "ChatGPT compaction generation timed out after 900000ms",
    });
  } finally {
    releaseBrowser?.();
    await cancelStructuredCompactionTrace(fallbackTrace, new Error("test cleanup"));
    mock.timers.reset();
    (worker as unknown as { run: (turn: BrowserTurn) => Promise<string> }).run = originalRun;
    chatGptTurnSessions.clear();
    await TurnBroker.forSocket(provider.chatgptWeb!.brokerSocketPath!).close();
    rmSync(root, { recursive: true, force: true });
  }
});
