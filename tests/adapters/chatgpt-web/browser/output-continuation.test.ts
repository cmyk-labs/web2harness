import { expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { ChatGptBrowserWorker } from "../../../../src/adapters/chatgpt-web/browser/browser-worker";
import { ChatGptOutputContinuation, OUTPUT_CONTINUATION_WINDOW_MS } from "../../../../src/adapters/chatgpt-web/browser/output-continuation";
import { ChatGptExternalTurnProgress } from "../../../../src/adapters/chatgpt-web/tools/turn-progress";

test("a continuation preserves exact segments and stops when the model makes no headway", () => {
  const state = new ChatGptOutputContinuation();
  state.retain("a", "重复");
  state.retain("a", "重复");
  expect(state.text).toBe("重复");
  expect(() => state.retain("a", "changed")).toThrow("changed");
  state.begin(); state.retain("b", "正文");
  expect(state.canContinue()).toBeTrue();
  state.begin(); state.retain("c", "正文");
  expect(state.canContinue()).toBeFalse();
  expect(() => state.begin()).toThrow("not available");
  expect(state.complete("结束")).toBe("重复正文正文结束");
  const blank = new ChatGptOutputContinuation();
  blank.retain("a", ""); expect(blank.canContinue()).toBeTrue();
  blank.begin(); blank.retain("b", " \n"); expect(blank.canContinue()).toBeFalse();
});

test("neither segment count nor answer length ends a logical response; only its window does", () => {
  const state = new ChatGptOutputContinuation();
  for (let segment = 0; segment < 64; segment++) {
    state.retain(`m${segment}`, `第${segment}段`.repeat(1_000), 1_000);
    expect(state.canContinue()).toBeTrue();
    state.begin();
  }
  expect(state.count).toBe(64);
  expect(state.expired(1_000 + OUTPUT_CONTINUATION_WINDOW_MS - 1)).toBeFalse();
  expect(state.expired(1_000 + OUTPUT_CONTINUATION_WINDOW_MS)).toBeTrue();
  state.retain("late", "新内容", 9_999_999);
  expect(state.expired(1_000 + OUTPUT_CONTINUATION_WINDOW_MS)).toBeTrue();
});

test("a complete or truncated native tool block cannot become a prose continuation", () => {
  for (const ending of ["", "\n```"] ) {
    const state = new ChatGptOutputContinuation();
    state.retain("a", 'Before\n```codex_tool_calls\n{"calls":[' + ending);
    expect(state.canContinue()).toBeFalse();
  }
  const state = new ChatGptOutputContinuation();
  state.retain("a", "Before"); state.begin();
  const block = '\n```codex_tool_calls\n{"calls":[]}\n```';
  expect(() => state.complete(block)).toThrow("tool-call");
  expect(state.complete(block, true)).toBe("Before" + block);
  // The model opens the block immediately although the retained text stopped mid-line.
  expect(state.complete(block.trimStart(), true)).toBe("Before" + block);
  expect(() => state.complete(block.trimStart())).toThrow("tool-call");
  const fragmented = new ChatGptOutputContinuation();
  fragmented.retain("a", "Before\n```codex_tool_"); fragmented.begin();
  expect(() => fragmented.complete('calls\n{"calls":[]}\n```', true)).toThrow("tool-call");
});

for (const scenario of ["complete", "long-chain", "exhausted", "foreign", "tool", "mcp-tool", "cancel", "mcp-complete", "mcp-denied", "mcp-exhausted"] as const)
test(`owned worker output continuation: ${scenario}`, async () => {
  const root = mkdtempSync(join(tmpdir(), "web2harness-output-continuation-"));
  try {
    const mcp = scenario.startsWith("mcp-");
    const exhausted = scenario === "exhausted" || scenario === "mcp-exhausted";
    const chain = scenario === "long-chain";
    const success = scenario === "complete" || scenario === "mcp-complete" || scenario === "tool" || chain;
    const worker: any = ChatGptBrowserWorker.forProvider({ adapter: "chatgpt-web", baseUrl: `browser://${root}`,
      chatgptWeb: { localToolsEnabled: mcp, solAvailable: true, extraHighAvailable: true,
        storageStatePath: join(root, "auth.json"), browserDiagnosticsPath: join(root, "diagnostics") } });
    const controller = new AbortController();
    const sessions: any[] = [];
    const absent: any = { filter() { return this; }, last() { return this; }, isVisible: async () => false };
    let wire = "", prompt = "", sends = 0, permits = 0, selections = 0, completed = 0;
    const receipts: string[] = [], delivered: string[] = [], prefixes: string[] = [];
    const reservations: number[] = [], commits: string[] = [];
    const page: any = Object.assign(new EventEmitter(), { isClosed: () => false,
      url: () => "https://chatgpt.com/?temporary-chat=true", evaluate: async () => ({}), locator: () => absent,
      context: () => ({ newCDPSession: async () => {
        const session = Object.assign(new EventEmitter(), { detach: async () => {}, send: async (method: string) =>
          method === "Page.getFrameTree" ? { frameTree: { frame: { id: "owned" } } }
            : method === "Network.streamResourceContent" ? { bufferedData: wire } : {} });
        sessions.push(session); return session;
      } }) });
    worker.prepareChatSurface = async () => ({});
    worker.selectModelAndEffort = async (_page: unknown, model: string, effort: string) => {
      expect(model).toBe("gpt-5.6-sol"); expect(effort).toBe("xhigh"); selections++;
      return { effort, localTools: mcp };
    };
    worker.captureSubmissionBaseline = async () => ({});
    worker.attachPromptWithCompactionRetry = async (_page: unknown, value: string) => { prompt = value; };
    worker.attachFiles = worker.assertSelectedEffort = async () => {};
    worker.prepareSendMethod = async () => "click";
    worker.requestQueueTarget = async () => ({ request: async (action: string, body: any) => {
      if (action === "send-begin") {
        permits++;
        if (scenario === "cancel" && permits === 2) controller.abort();
        return { allowed: true, permit: `permit-${permits}` };
      }
      if (action === "send-end") receipts.push(body.outcome);
      return {};
    } });
    worker.sendAttachedPrompt = async (_page: unknown, _baseline: unknown, _capture: unknown,
      signal: AbortSignal, _progress: unknown, lifecycle: any) => {
      signal.throwIfAborted();
      await lifecycle.onSendActivated();
      sends++;
      if (sends > 1 && scenario === "complete") expect(prompt).toContain("Do not call tools");
      const text = sends === 1 ? "第一段，重复。" : scenario === "tool" || scenario === "mcp-tool"
        ? '\n```codex_tool_calls\n{"calls":[]}\n```' : exhausted ? "重复。第2段。" : `重复。第${sends}段。`;
      prefixes.push(text);
      const limited = sends === 1 || exhausted || (chain && sends < 6);
      const conversation = scenario === "foreign" && sends > 1 ? "foreign" : "owned-conversation";
      const user = { id: `u${sends}`, author: { role: "user" }, content: { content_type: "text", parts: [prompt] } };
      const frames = ["v1", { type: "input_message", conversation_id: conversation, input_message: user },
        { message: { id: `a${sends}`, author: { role: "assistant" }, channel: "final", recipient: "all",
          content: { content_type: "text", parts: [text] }, status: "finished_successfully", end_turn: !limited,
          metadata: { parent_id: user.id, is_complete: !limited, finish_details: { type: limited ? "max_tokens" : "stop" } } }, conversation_id: conversation },
        { type: "message_stream_complete", conversation_id: conversation }, "[DONE]"];
      wire = Buffer.from(frames.map(frame => `data: ${frame === "[DONE]" ? frame : JSON.stringify(frame)}\n\n`).join("")).toString("base64");
      for (const session of sessions) {
        session.emit("Network.requestWillBeSent", { frameId: "owned", requestId: `response-${sends}`, request: {
          method: "POST", url: "https://chatgpt.com/backend-api/f/conversation",
          postData: JSON.stringify({ action: "next", messages: [user], ...(sends > 1 ? { conversation_id: "owned-conversation" } : {}) }) } });
        session.emit("Network.responseReceived", { requestId: `response-${sends}`, response: { status: 200, mimeType: "text/event-stream" } });
        session.emit("Network.loadingFinished", { requestId: `response-${sends}` });
      }
      await lifecycle.onSubmitted();
      return "response_stream";
    };
    worker.waitForNewAssistantTurn = async () => { throw Error("No rendered answer in fixture"); };
    const run = worker.runBrowserTurnObserved({ traceId: `output-${scenario}`, modelId: "gpt-5.6-sol", reasoning: "xhigh",
      capabilities: { localToolsEnabled: mcp, solAvailable: true, extraHighAvailable: true }, ...mcp ? {
        externalProgress: new ChatGptExternalTurnProgress(),
        completionFence: {
          begin: async () => ({ state: "ready", revision: 0 }),
          reserveTextContinuation: async (revision: number, attempt: number) => {
            expect(revision).toBe(0); expect(attempt).toBe(reservations.length + 1);
            reservations.push(attempt);
            return scenario === "mcp-denied" ? { state: "denied", reason: "manual" }
              : { state: "reserved", revision, attempt, reservationId: `reservation-${attempt}` };
          },
          commit: async (revision: number, answer: string, reservationId: string) => {
            expect(revision).toBe(0); expect(reservationId).toBe(`reservation-${reservations.length}`);
            expect(sends).toBe(2); expect(answer).toBe(prefixes.join("")); commits.push(answer);
            return { state: "committed", revision };
          },
        },
      } : { nativeToolDefinitions: scenario === "tool" ? [{ name: "read", description: "Read", parameters: {} }] : [] },
      queueTicket: { id: "owned", secret: "fixture" }, abortSignal: controller.signal,
      prepare: async () => ({ text: "input", images: [], release() {} }), onTextDelta: (text: string) => delivered.push(text),
      onResponseCompleted: () => { completed++; },
    }, undefined, page);
    if (success) {
      expect(await run).toBe(prefixes.join(""));
      expect(delivered).toEqual([prefixes.join("")]);
      expect(completed).toBe(1);
    } else if (scenario === "cancel") {
      await expect(run).rejects.toMatchObject({ name: "AbortError" });
      expect(sends).toBe(1); expect(delivered).toEqual([]);
    } else {
      await expect(run).rejects.toMatchObject({ name: "ChatGptIncompleteResponse",
        reason: exhausted || scenario === "mcp-denied" ? "max_output_tokens" : "continuation_failed",
        continuationCount: exhausted ? 2 : scenario === "mcp-denied" ? 0 : 1,
        text: exhausted ? "第一段，重复。重复。第2段。重复。第2段。" : "第一段，重复。" });
      expect(delivered).toEqual([]);
    }
    expect(sends).toBe(scenario === "cancel" || scenario === "mcp-denied" ? 1 : exhausted ? 3 : chain ? 6 : 2);
    expect(commits).toEqual(scenario === "mcp-complete" ? [prefixes.join("")] : []);
    if (mcp) expect(reservations).toEqual(exhausted ? [1, 2] : [1]);
    expect(receipts.filter(value => value === "confirmed")).toHaveLength(sends);
    expect(selections).toBe(permits);
  } finally {
    if (dirname(resolve(root)) !== resolve(tmpdir()) || !basename(root).startsWith("web2harness-output-continuation-")) throw Error("Unexpected fixture directory");
    rmSync(root, { recursive: true, force: true });
  }
});
