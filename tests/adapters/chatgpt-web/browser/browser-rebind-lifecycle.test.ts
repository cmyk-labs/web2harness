import { expect, spyOn, test } from "bun:test";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import * as launcherClient from "../../../../src/browser/launcher-client";
import { ChatGptBrowserWorker } from "../../../../src/adapters/chatgpt-web/browser/browser-worker";
import { ChatGptBrowserObservationTimeoutError } from "../../../../src/adapters/chatgpt-web/browser/turn-observation";

function gate() {
  let release!: () => void;
  let fail!: (error: Error) => void;
  const promise = new Promise<void>((resolveGate, rejectGate) => { release = resolveGate; fail = rejectGate; });
  return { promise, release, fail };
}

async function until(ready: () => boolean, description: string, timeoutMs = 3_000): Promise<void> {
  const deadline = performance.now() + timeoutMs;
  while (!ready()) {
    if (performance.now() >= deadline) throw Error(`Rebind fixture timed out: ${description}`);
    await new Promise(resolveWait => setTimeout(resolveWait, 5));
  }
}

type Boundary = "disconnect" | "connect" | "viewport";
type Outcome = { value?: unknown; error?: unknown };

// Like browser-binding-reconciliation, retain the actual worker loop, pending binding,
// observation recovery, source/stream observers, completion and abort handling. Only
// browser/launcher/queue I/O is synthetic; no browser or account is accessed.
function fixture(rebind = true) {
  const prefix = "web2harness-rebind-lifecycle-";
  const root = mkdtempSync(join(tmpdir(), prefix));
  const cancel = new AbortController();
  const disconnect = gate(), connect = gate(), viewport = gate();
  if (!rebind) disconnect.release(); // Ordinary final cleanup must not simulate a handoff.
  const events: string[] = [];
  const receipts: unknown[] = [];
  const delivered: string[] = [];
  const sessions: EventEmitter[] = [];
  const connectionCalls: Array<{ surface: string | undefined; signal: AbortSignal | undefined }> = [];
  const reads: string[] = [];
  let outcome: Outcome | undefined;
  let submitted = false, timedOut = false, answerReady = false, nativeTargetClosed = false;
  let sends = 0, completed = 0, physicalCloses = 0, released = false;
  let prompt = "";
  const userIdentity = "group:user:fixture-turn", answerIdentity = "group:assistant:fixture-turn";
  const user = { id: "fixture-user", author: { role: "user" }, content: { content_type: "text", parts: ["input"] } };
  const initial = Buffer.from(["v1", { type: "input_message", conversation_id: "fixture-conversation", input_message: user }]
    .map(value => `data: ${JSON.stringify(value)}\n\n`).join("")).toString("base64");

  function browserPage(name: string) {
    let disconnected = false, closes = 0;
    const absent: any = { filter() { return this; }, last() { return this; }, first() { return this; },
      getByText() { return this; }, getByTestId() { return this; }, locator() { return this; },
      count: async () => 0, isVisible: async () => false };
    const answer = { ...absent, owner: name, count: async () => answerReady ? 1 : 0 };
    const browser = { isConnected: () => !disconnected, close: async () => {
      closes++;
      disconnected = true; // CDP transport disconnect marks this Playwright Page closed.
      events.push(`${name}:disconnect`);
      if (name === "old") await disconnect.promise;
    } };
    const context = { browser: () => browser, newCDPSession: async () => {
      const session = Object.assign(new EventEmitter(), { detach: async () => {}, send: async (method: string) =>
        method === "Page.getFrameTree" ? { frameTree: { frame: { id: "fixture-frame" } } }
          : method === "Network.streamResourceContent" ? { bufferedData: initial } : {} });
      sessions.push(session);
      return session;
    } };
    const page: any = Object.assign(new EventEmitter(), {
      isClosed: () => disconnected || nativeTargetClosed,
      close: async () => { physicalCloses++; nativeTargetClosed = true; },
      url: () => "https://chatgpt.com/?temporary-chat=true",
      evaluate: async () => ({ complete: answerReady, revision: answerReady ? 1 : 0 }),
      waitForFunction: async () => {
        if (name === "new") { events.push("new:viewport"); await viewport.promise; }
      },
      locator: (selector: string) => selector.includes("fixture-turn") ? answer : absent,
      context: () => context,
    });
    return { browser, context, page, closes: () => closes };
  }
  const old = browserPage("old"), replacement = browserPage("new");
  const connectSpy = spyOn(launcherClient, "connectLauncherBrowserHost").mockImplementation(async (_path, _timeout, surface, signal) => {
    connectionCalls.push({ surface, signal });
    if (connectionCalls.length === 1) return old as any;
    if (connectionCalls.length !== 2) throw Error("Unexpected third connection");
    events.push("new:connect");
    // Deliberately allow a connection to arrive after cancellation. The worker must
    // retire it even if an underlying CDP connect cannot be interrupted immediately.
    await connect.promise;
    events.push("new:connected");
    return replacement as any;
  });
  const notifySpy = spyOn(launcherClient, "notifyLauncherTurn").mockImplementation(async () => ({} as any));
  const worker: any = ChatGptBrowserWorker.forProvider({ adapter: "chatgpt-web", baseUrl: `browser://${root}`,
    chatgptWeb: { localToolsEnabled: false, solAvailable: true, extraHighAvailable: true, proAvailable: false,
      browserHost: "launcher", browserHostDescriptorPath: join(root, "host.json"), useSavedChats: false,
      storageStatePath: join(root, "auth.json"), browserDiagnosticsPath: join(root, "diagnostics") } });
  const composer = { press: async () => {}, locator: () => ({ locator: () => ({
    waitFor: async () => {}, isEnabled: async () => true, click: async ({ trial }: { trial?: boolean }) => {
      if (trial) return;
      sends++;
      for (const session of sessions) {
        session.emit("Network.requestWillBeSent", { frameId: "fixture-frame", requestId: "fixture-response",
          request: { method: "POST", url: "https://chatgpt.com/backend-api/f/conversation",
            postData: JSON.stringify({ action: "next", messages: [{ ...user, content: { parts: [prompt] } }] }) } });
        session.emit("Network.responseReceived", { requestId: "fixture-response",
          response: { status: 200, mimeType: "text/event-stream", url: "https://chatgpt.com/backend-api/f/conversation" } });
      }
    },
  }) }) };
  worker.activeComposer = worker.prepareChatSurface = async () => composer;
  worker.selectModelAndEffort = async () => ({ effort: "xhigh", localTools: false });
  worker.captureSubmissionBaseline = async () => ({ initialTurnIdentities: [], domCache: {} });
  worker.attachPromptWithCompactionRetry = async (_page: unknown, value: string) => { prompt = value; };
  worker.attachFiles = worker.assertSelectedEffort = async () => {};
  worker.waitForSubmissionAcceptedWithRecovery = async () => "response_stream";
  worker.requestQueueTarget = async () => ({ request: async (action: string, body: unknown) => {
    if (action === "send-begin") return { allowed: true, permit: "fixture-permit" };
    if (action === "send-end") receipts.push(body);
    return {};
  } });
  worker.submissionDomState = async (page: unknown) => {
    const owner = page === old.page ? "old" : page === replacement.page ? "new" : "unknown";
    reads.push(owner);
    if (rebind && submitted && !timedOut && page === old.page) {
      timedOut = true;
      events.push("old:binding-timeout");
      throw new ChatGptBrowserObservationTimeoutError(5_000);
    }
    return { turnIdentities: answerReady ? [userIdentity, answerIdentity] : [userIdentity], userIdentities: [userIdentity],
      responseIdentities: answerReady ? [answerIdentity] : [], visibleStopButtonCount: 0 };
  };
  worker.responseDomSnapshot = async (locator: { owner?: string }) => {
    expect(locator.owner).toBe("new");
    return { responsePresent: true, contentState: "complete", visibleText: "fixture answer", fullHtml: "<p>fixture answer</p>",
      markdownSegments: [{ key: "answer", tag: "p", html: "<p>fixture answer</p>", text: "fixture answer", streamable: true }],
      completionActionVisible: true, stoppedThinkingVisible: false, traceBlocks: [] };
  };
  // Make native DOM mutation waits finite; keep the real binding and abort wrappers.
  worker.waitForTurnDomMutation = async () => { await new Promise(resolveWake => setTimeout(resolveWake, 10)); };
  expect(worker.waitForNewAssistantTurn).toBe((ChatGptBrowserWorker.prototype as any).waitForNewAssistantTurn);
  expect(worker.runBrowserTurnObserved).toBe((ChatGptBrowserWorker.prototype as any).runBrowserTurnObserved);
  const result: Promise<Outcome> = worker.runBrowserTurnObserved({ traceId: "fixture-rebind-lifecycle",
    modelId: "gpt-5.6-sol", reasoning: "xhigh",
    capabilities: { localToolsEnabled: false, solAvailable: true, extraHighAvailable: true, proAvailable: false },
    queueTicket: { id: "fixture-task", secret: "fixture-secret" }, abortSignal: cancel.signal,
    prepare: async () => ({ text: "input", images: [], release() { released = true; } }),
    onSubmitted: () => { submitted = true; }, onTextDelta: (text: string) => delivered.push(text),
    onResponseCompleted: () => { completed++; },
  }, "fixture-surface").then((value: unknown) => outcome = { value }, (error: unknown) => outcome = { error });

  return {
    cancel, disconnect, connect, viewport, result, events, reads, connectionCalls, old, replacement,
    outcome: () => outcome,
    async reach(boundary: Boundary) {
      await until(() => events.includes("old:disconnect") || outcome !== undefined, "binding-triggered disconnect", 5_000);
      expect(events).toContain("old:binding-timeout");
      if (boundary !== "disconnect") {
        disconnect.release();
        await until(() => events.includes("new:connect") || outcome !== undefined, "replacement connect");
        expect(events).toContain("new:connect");
      }
      if (boundary === "viewport") {
        connect.release();
        await until(() => events.includes("new:viewport") || outcome !== undefined, "replacement viewport");
        expect(events).toContain("new:viewport");
      }
      expect(outcome).toBeUndefined();
    },
    async remainsPending() {
      // Cross multiple real 250ms loop polls with a disconnected old Page.
      await new Promise(resolveWait => setTimeout(resolveWait, 650));
      expect(outcome).toBeUndefined();
      expect(cancel.signal.aborted).toBeFalse();
      expect(nativeTargetClosed).toBeFalse();
      expect(physicalCloses).toBe(0);
      expect(old.closes()).toBe(1); // No failure cleanup racing the pending handoff.
    },
    finishAnswer() { answerReady = true; viewport.release(); },
    closeNativeTarget() { nativeTargetClosed = true; },
    async submitted() { await until(() => submitted || outcome !== undefined, "submission"); expect(submitted).toBeTrue(); },
    assertSingleSend() {
      expect(sends).toBe(1);
      expect(receipts).toEqual([{ id: "fixture-task", secret: "fixture-secret", permit: "fixture-permit", outcome: "confirmed" }]);
      expect(connectionCalls.every(call => call.surface === "fixture-surface")).toBeTrue();
      expect(physicalCloses).toBe(0);
    },
    assertAnswer() { expect(delivered.join("")).toBe("fixture answer"); expect(completed).toBe(1); expect(released).toBeTrue(); },
    assertNoAnswer() { expect(delivered).toEqual([]); expect(completed).toBe(0); },
    async dispose() {
      cancel.abort();
      disconnect.release(); connect.release(); viewport.release();
      await result;
      // Let a deliberately late, uncancellable mock connection finish its retirement.
      await new Promise(resolveWait => setTimeout(resolveWait, 20));
      connectSpy.mockRestore(); notifySpy.mockRestore();
      if (dirname(resolve(root)) !== resolve(tmpdir()) || !basename(root).startsWith(prefix)) throw Error("Unexpected rebind fixture directory");
      rmSync(root, { recursive: true, force: true });
    },
  };
}

test("background binding rebind crosses disconnect/connect/viewport without cancellation or another send", async () => {
  const f = fixture();
  try {
    for (const boundary of ["disconnect", "connect", "viewport"] as const) {
      await f.reach(boundary);
      await f.remainsPending();
    }
    f.finishAnswer();
    await until(() => f.outcome() !== undefined, "completed answer after handoff");
    expect(await f.result).toEqual({ value: "fixture answer" });
    expect(f.reads).toContain("new");
    expect(f.connectionCalls).toHaveLength(2);
    expect(f.old.closes()).toBe(1);
    expect(f.replacement.closes()).toBe(1);
    f.assertAnswer(); f.assertSingleSend();
  } finally { await f.dispose(); }
}, 10_000);

for (const boundary of ["disconnect", "connect", "viewport"] as const) {
  test(`caller abort during ${boundary} ends before handoff and retires any late connection`, async () => {
    const f = fixture();
    try {
      await f.reach(boundary);
      const abortAt = performance.now();
      f.cancel.abort();
      await until(() => f.outcome() !== undefined, "caller abort while handoff remains blocked");
      expect(performance.now() - abortAt).toBeLessThan(1_500);
      expect(await f.result).toMatchObject({ error: { name: "AbortError" } });
      f.assertNoAnswer(); f.assertSingleSend();
      f.disconnect.release(); f.connect.release(); f.viewport.release();
      if (boundary !== "disconnect") {
        await until(() => f.replacement.closes() > 0, "late replacement connection retirement");
        expect(f.replacement.closes()).toBe(1);
      } else {
        await new Promise(resolveWait => setTimeout(resolveWait, 50));
        expect(f.connectionCalls).toHaveLength(1);
      }
    } finally { await f.dispose(); }
  }, 10_000);
}

for (const afterRebind of [false, true]) {
  test(`real user page closure ${afterRebind ? "after rebind" : "without rebind"} still fails`, async () => {
    const f = fixture(afterRebind);
    try {
      if (afterRebind) {
        await f.reach("viewport");
        f.viewport.release();
        await until(() => f.reads.includes("new") || f.outcome() !== undefined, "binding on replacement page");
        expect(f.reads).toContain("new");
      } else await f.submitted();
      f.closeNativeTarget();
      await until(() => f.outcome() !== undefined, "real native target closure");
      expect(await f.result).toMatchObject({ error: { code: "client_cancelled" } });
      expect(f.cancel.signal.aborted).toBeFalse();
      f.assertNoAnswer(); f.assertSingleSend();
    } finally { await f.dispose(); }
  }, 10_000);
}

for (const boundary of ["disconnect", "connect", "viewport"] as const) {
  test(`background rebind ${boundary} failure preserves its cause instead of reporting page closure`, async () => {
    const f = fixture();
    try {
      await f.reach(boundary);
      const failure = new Error(`fixture ${boundary} failed`);
      f[boundary].fail(failure);
      await until(() => f.outcome() !== undefined, "rebind failure propagation");
      const error = (await f.result).error;
      if (boundary === "viewport") {
        // The existing viewport boundary adds useful context while retaining cause.
        expect(error).toMatchObject({ message: "ChatGPT browser surface did not expose an operational viewport: fixture viewport failed" });
        expect((error as Error).cause).toBe(failure);
      } else expect(error).toBe(failure);
      expect(f.cancel.signal.aborted).toBeFalse();
      f.assertNoAnswer(); f.assertSingleSend();
    } finally { await f.dispose(); }
  }, 10_000);
}
