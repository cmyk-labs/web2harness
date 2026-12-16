import { expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { ChatGptBrowserWorker } from "../../../../src/adapters/chatgpt-web/browser/browser-worker";

type Scenario = "ready-abort" | "observer-abort" | "click-abort"
  | "before-enter-abort" | "enter-abort" | "click-then-before-enter-abort"
  | "bound-request-abort" | "unbound-request-abort" | "receipt-before-input";

// Keep the production worker, sendAttachedPrompt and input/acceptance race intact.
// Only page/queue transports, readiness and unrelated preparation are simulated.
async function withSendFixture(scenario: Scenario, check: (fixture: {
  run: () => Promise<string>;
  calls: string[];
  deltas: string[];
  receipts: Array<Record<string, unknown>>;
  submitted: () => number;
  released: () => number;
}) => Promise<void>) {
  const root = mkdtempSync(join(tmpdir(), "web2harness-send-cancellation-"));
  try {
    const worker: any = ChatGptBrowserWorker.forProvider({ adapter: "chatgpt-web",
      baseUrl: `browser://${root}`, chatgptWeb: { localToolsEnabled: false,
        solAvailable: true, extraHighAvailable: true, proAvailable: false,
        storageStatePath: join(root, "auth.json"), browserDiagnosticsPath: join(root, "diagnostics") } });
    const cancel = new AbortController();
    const calls: string[] = [], deltas: string[] = [], receipts: Array<Record<string, unknown>> = [];
    let readyChecks = 0, fallbackSelected = false, submitted = 0, released = 0, streamReads = 0;
    let prompt = "";
    const inputText = "Synthetic cancellation-boundary input";
    const answer = "Fixture accepted answer.";
    const user = { id: "fixture-user", author: { role: "user" },
      content: { content_type: "text", parts: [inputText] } };
    const frames = ["v1", { type: "input_message", conversation_id: "fixture-conversation", input_message: user },
      { p: "", o: "add", v: { conversation_id: "fixture-conversation", message: {
        id: "fixture-answer", author: { role: "assistant" }, channel: "final", recipient: "all",
        content: { content_type: "text", parts: [answer] }, status: "finished_successfully", end_turn: true,
        metadata: { parent_id: user.id, is_complete: true, finish_details: { type: "stop" } },
      } } }, { type: "message_stream_complete", conversation_id: "fixture-conversation" }, "[DONE]"];
    const bufferedData = Buffer.from(frames.map(frame =>
      `data: ${frame === "[DONE]" ? frame : JSON.stringify(frame)}\n\n`).join("")).toString("base64");
    const sourceSessions: EventEmitter[] = [];
    const absent: any = { filter() { return this; }, last() { return this; },
      getByText() { return this; }, getByTestId() { return this; }, isVisible: async () => false };
    const page: any = Object.assign(new EventEmitter(), {
      isClosed: () => false, url: () => "https://chatgpt.com/?temporary-chat=true",
      evaluate: async () => ({}), locator: () => absent,
      context: () => ({ browser: () => ({ isConnected: () => true }), newCDPSession: async () => {
        const session = Object.assign(new EventEmitter(), {
          detach: async () => {},
          send: async (method: string) => {
            if (method === "Page.getFrameTree") return { frameTree: { frame: { id: "fixture-frame" } } };
            if (method === "Network.streamResourceContent") { streamReads++; return { bufferedData }; }
            return {};
          },
        });
        sourceSessions.push(session);
        return session;
      } }),
    });
    const abort = () => {
      cancel.abort(new DOMException("Fixture task superseded", "AbortError"));
      cancel.signal.throwIfAborted();
    };
    const emitRequest = (bound: boolean) => {
      expect(prompt).toBe(inputText);
      for (const session of sourceSessions) session.emit("Network.requestWillBeSent", { frameId: "fixture-frame", requestId: "fixture-response",
        request: { method: "POST", url: "https://chatgpt.com/backend-api/f/conversation",
          postData: JSON.stringify({ action: "next", messages: [{ ...user,
            content: { parts: [bound ? prompt : "Another task's prompt"] } }] }) } });
    };
    const button = {
      click: async (options: { trial?: boolean }) => {
        if (options.trial) { calls.push("trial"); return; }
        calls.push("click");
        if (scenario === "click-abort") abort();
        if (scenario === "click-then-before-enter-abort") {
          fallbackSelected = true;
          throw new Error("Pointer input failed after invocation");
        }
      },
    };
    const composer = { locator: () => ({ locator: () => button }), press: async (key: string) => {
      expect(key).toBe("Enter");
      calls.push("enter");
      if (scenario === "enter-abort") abort();
    } };
    worker.activeComposer = async () => {
      if (fallbackSelected && ["before-enter-abort", "click-then-before-enter-abort"].includes(scenario)) {
        calls.push("before-enter");
        abort();
      }
      return composer;
    };
    worker.prepareChatSurface = async () => composer;
    worker.selectModelAndEffort = async () => ({ effort: "high", localTools: false });
    worker.captureSubmissionBaseline = async () => ({});
    worker.attachPromptWithCompactionRetry = async (_page: unknown, value: string) => { prompt = value; };
    worker.attachFiles = worker.assertSelectedEffort = async () => {};
    worker.currentSubmissionEvidence = async () => undefined;
    worker.waitForSendReady = async () => {
      if (++readyChecks === 1) return; // The real preflight performs only a trial click.
      calls.push("ready");
      expect(calls).toContain("armed");
      if (scenario === "ready-abort") abort();
      if (scenario === "before-enter-abort" || scenario === "enter-abort") {
        fallbackSelected = true;
        throw new Error("Send became disabled after preflight");
      }
      if (scenario === "bound-request-abort" || scenario === "unbound-request-abort") {
        emitRequest(scenario === "bound-request-abort");
        abort();
      }
      if (scenario === "receipt-before-input") {
        emitRequest(true);
        for (const session of sourceSessions) session.emit("Network.responseReceived", { requestId: "fixture-response", response: {
          status: 200, mimeType: "text/event-stream", url: "https://chatgpt.com/backend-api/f/conversation",
        } });
        // Let the real source consume its buffered SSE before readiness returns.
        await new Promise<void>(done => setImmediate(done));
        expect(streamReads).toBeGreaterThan(0);
      }
    };
    if (scenario === "observer-abort") {
      // This observer runs in the microtask ahead of the input action. The input
      // signal check must reject before the dispatch callback or click can run.
      worker.waitForSubmissionAccepted = async () => { calls.push("observer"); abort(); };
    }
    worker.requestQueueTarget = async () => ({ request: async (action: string, body: Record<string, unknown>) => {
      if (action === "send-begin") { calls.push("permit"); return { allowed: true, permit: "owned-permit" }; }
      if (action === "send-end") receipts.push(body);
      return {};
    } });
    await check({
      run: () => worker.runBrowserTurnObserved({ traceId: `send-cancellation-${scenario}`,
        modelId: "gpt-5.6-sol", modelFamily: "6", reasoning: "high",
        capabilities: { localToolsEnabled: false, solAvailable: true, extraHighAvailable: true, proAvailable: false },
        nativeToolDefinitions: [], queueTicket: { id: "owned-task", secret: "fixture-secret" },
        abortSignal: cancel.signal,
        prepare: async () => ({ text: inputText, images: [], release() { released++; } }),
        onSendActivated: () => { calls.push("armed"); },
        onSubmitted: () => { submitted++; },
        onTextDelta: (text: string) => { deltas.push(text); },
      }, undefined, page),
      calls, deltas, receipts, submitted: () => submitted, released: () => released,
    });
  } finally {
    if (dirname(resolve(root)) !== resolve(tmpdir()) || !basename(root).startsWith("web2harness-send-cancellation-")) {
      throw new Error("Unexpected cancellation fixture directory");
    }
    rmSync(root, { recursive: true, force: true });
  }
}

const cancelledCases: Array<{ scenario: Scenario; inputs: Array<"click" | "enter">; outcome: "not-sent" | "unknown" }> = [
  { scenario: "ready-abort", inputs: [], outcome: "not-sent" },
  { scenario: "observer-abort", inputs: [], outcome: "not-sent" },
  { scenario: "click-abort", inputs: ["click"], outcome: "unknown" },
  { scenario: "before-enter-abort", inputs: [], outcome: "not-sent" },
  { scenario: "enter-abort", inputs: ["enter"], outcome: "unknown" },
  { scenario: "click-then-before-enter-abort", inputs: ["click"], outcome: "unknown" },
  { scenario: "bound-request-abort", inputs: [], outcome: "unknown" },
  { scenario: "unbound-request-abort", inputs: [], outcome: "not-sent" },
];

for (const { scenario, inputs, outcome } of cancelledCases) {
  test(`worker send cancellation: ${scenario} settles ${outcome} without extra input`, async () => {
    await withSendFixture(scenario, async fixture => {
      await expect(fixture.run()).rejects.toMatchObject({ name: "AbortError" });
      expect(fixture.calls.filter(call => call === "click" || call === "enter")).toEqual(inputs);
      expect(fixture.calls.filter(call => call === "armed")).toHaveLength(1);
      expect(fixture.calls).toContain("ready");
      if (scenario === "observer-abort") expect(fixture.calls).toContain("observer");
      if (scenario.includes("before-enter")) expect(fixture.calls).toContain("before-enter");
      expect(fixture.receipts).toEqual([{ id: "owned-task", secret: "fixture-secret", permit: "owned-permit", outcome }]);
      expect(fixture.submitted()).toBe(0);
      expect(fixture.deltas).toEqual([]);
      expect(fixture.released()).toBe(1);
    });
  });
}

test("worker accepts an identity-bound receipt before actual input with one confirmed queue receipt", async () => {
  await withSendFixture("receipt-before-input", async fixture => {
    expect(await fixture.run()).toBe("Fixture accepted answer.");
    expect(fixture.calls.filter(call => call === "click" || call === "enter")).toEqual([]);
    expect(fixture.calls.filter(call => call === "armed")).toHaveLength(1);
    expect(fixture.receipts).toEqual([{ id: "owned-task", secret: "fixture-secret", permit: "owned-permit", outcome: "confirmed" }]);
    expect(fixture.submitted()).toBe(1);
    expect(fixture.deltas).toEqual(["Fixture accepted answer."]);
    expect(fixture.released()).toBe(1);
  });
});
