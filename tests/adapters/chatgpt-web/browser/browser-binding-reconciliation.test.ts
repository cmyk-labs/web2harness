import { expect, spyOn, test } from "bun:test";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { ChatGptBrowserWorker } from "../../../../src/adapters/chatgpt-web/browser/browser-worker";
import { CHATGPT_RESPONSE_DOM_GRACE_MS, CHATGPT_RESPONSE_EXTRACTION_TIMEOUT_MS } from "../../../../src/adapters/chatgpt-web/browser/turn-observation";

async function until(ready: () => boolean): Promise<void> {
  const deadline = performance.now() + 3_000;
  while (!ready()) {
    if (performance.now() >= deadline) throw Error("Binding fixture did not reach its next observation");
    await new Promise(resolve => setTimeout(resolve, 5));
  }
}

// Keep the real main loop, source observer, binding, deadline checks and abort wrappers.
// Only browser/queue I/O and DOM mutation wakeups are synthetic. No browser is launched.
for (const transport of ["finished", "cancelled-after-done"] as const) {
  for (const terminal of ["deadline", "abort"] as const) {
    test(`real binding preserves reconciliation after ${transport} until ${terminal}`, async () => {
      const root = mkdtempSync(join(tmpdir(), "web2harness-binding-reconciliation-"));
      const cancel = new AbortController();
      const wakes: Array<() => void> = [];
      const startedAt = 1_000_000;
      let now = startedAt;
      const clock = spyOn(Date, "now").mockImplementation(() => now);
      let reconciliationAt: number | undefined;
      const events: string[] = [];
      const log = spyOn(console, "error").mockImplementation((line: unknown) => {
        const prefix = "@web2harness/diagnostic ";
        if (typeof line !== "string" || !line.startsWith(prefix)) return;
        const record = JSON.parse(line.slice(prefix.length));
        events.push(record.event);
        if (record.event === "browser.response_reconciliation") reconciliationAt = now;
      });
      let outcome: { value?: unknown; error?: unknown } | undefined;
      let result: Promise<{ value?: unknown; error?: unknown }> | undefined;
      try {
        const worker: any = ChatGptBrowserWorker.forProvider({ adapter: "chatgpt-web", baseUrl: `browser://${root}`,
          chatgptWeb: { localToolsEnabled: false, solAvailable: true, extraHighAvailable: true, proAvailable: false,
            useSavedChats: false, storageStatePath: join(root, "auth.json"), browserDiagnosticsPath: join(root, "diagnostics") } });
        const sessions: EventEmitter[] = [];
        const user = { id: "fixture-user", author: { role: "user" }, content: { content_type: "text", parts: ["input"] } };
        const encoded = (values: unknown[]) => Buffer.from(values.map(value =>
          `data: ${value === "[DONE]" ? value : JSON.stringify(value)}\n\n`).join("")).toString("base64");
        const initial = encoded(["v1", { type: "input_message", conversation_id: "fixture-conversation", input_message: user }]);
        const end = encoded([{ type: "message_stream_complete", conversation_id: "fixture-conversation" }, "[DONE]"]);
        const absent: any = { filter() { return this; }, last() { return this; }, getByText() { return this; },
          getByTestId() { return this; }, isVisible: async () => false };
        const page: any = Object.assign(new EventEmitter(), { isClosed: () => false,
          url: () => "https://chatgpt.com/?temporary-chat=true", evaluate: async () => ({}), locator: () => absent,
          context: () => ({ newCDPSession: async () => {
            const session = Object.assign(new EventEmitter(), { detach: async () => {}, send: async (method: string) =>
              method === "Page.getFrameTree" ? { frameTree: { frame: { id: "fixture-frame" } } }
                : method === "Network.streamResourceContent" ? { bufferedData: initial } : {} });
            sessions.push(session);
            return session;
          } }) });
        let prompt = "", sends = 0, completed = 0;
        const delivered: string[] = [];
        const receipts: unknown[] = [];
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
        const bindingReads: number[] = [];
        let bindingSignal: AbortSignal | undefined;
        worker.submissionDomState = async (_page: unknown, _cache: unknown, signal?: AbortSignal) => {
          bindingReads.push(now);
          bindingSignal = signal;
          return { turnIdentities: ["fixture-user-turn"], userIdentities: ["fixture-user-turn"],
            responseIdentities: [], visibleStopButtonCount: 0 };
        };
        worker.waitForTurnDomMutation = async () => new Promise<void>(resolveWake => wakes.push(resolveWake));
        // In particular, do not replace waitForNewAssistantTurn with a pending promise: that
        // would mask the independent missing-assistant deadline this fixture must exercise.
        expect(worker.waitForNewAssistantTurn).toBe((ChatGptBrowserWorker.prototype as any).waitForNewAssistantTurn);
        result = worker.runBrowserTurnObserved({ traceId: `binding-${transport}-${terminal}`,
          modelId: "gpt-5.6-sol", reasoning: "xhigh",
          capabilities: { localToolsEnabled: false, solAvailable: true, extraHighAvailable: true, proAvailable: false },
          queueTicket: { id: "fixture-task", secret: "fixture-secret" }, abortSignal: cancel.signal,
          prepare: async () => ({ text: "input", images: [], release() {} }),
          onTextDelta: (text: string) => delivered.push(text), onResponseCompleted: () => { completed++; },
        }, undefined, page).then((value: unknown) => outcome = { value }, (error: unknown) => outcome = { error });

        await until(() => wakes.length === 1 || outcome !== undefined);
        expect(outcome).toBeUndefined();
        const initialReadCount = bindingReads.length; // Includes the send preflight DOM read.
        expect(initialReadCount).toBeGreaterThan(0);
        expect(bindingReads.every(at => at === startedAt)).toBeTrue();
        // A07's observed deadlines differed by 538ms. Hold the binding asleep across this
        // transition while the actual source reaches awaiting_final and the main loop starts
        // its own reconciliation allowance. No assistant node or Stop button ever appears.
        now = startedAt + 538;
        for (const session of sessions) {
          session.emit("Network.dataReceived", { requestId: "fixture-response", data: end });
          session.emit(transport === "finished" ? "Network.loadingFinished" : "Network.loadingFailed",
            { requestId: "fixture-response", ...(transport === "cancelled-after-done" ? { errorText: "net::ERR_ABORTED", canceled: true } : {}) });
        }
        await until(() => reconciliationAt !== undefined || outcome !== undefined);
        expect(outcome).toBeUndefined();
        expect(reconciliationAt).toBe(startedAt + 538);

        now = startedAt + CHATGPT_RESPONSE_DOM_GRACE_MS;
        wakes.shift()!();
        await until(() => wakes.length === 1 || outcome !== undefined);
        expect(outcome).toBeUndefined();
        expect(bindingReads.slice(initialReadCount)).toEqual([now]);
        expect(bindingSignal?.aborted).toBeFalse();
        expect(delivered).toEqual([]);
        expect(completed).toBe(0);

        if (terminal === "abort") cancel.abort();
        else {
          now = reconciliationAt! + CHATGPT_RESPONSE_EXTRACTION_TIMEOUT_MS - 1;
          wakes.shift()!();
          await until(() => wakes.length === 1 || outcome !== undefined);
          expect(outcome).toBeUndefined();
          expect(bindingReads.at(-1)).toBe(now);
          now++;
        }
        const settled = await result!;
        expect(settled.error).toMatchObject(terminal === "abort" ? { name: "AbortError" }
          : { code: "chatgpt_public_answer_missing", retryable: false });
        expect(now - startedAt).toBe(terminal === "abort" ? CHATGPT_RESPONSE_DOM_GRACE_MS : 538 + CHATGPT_RESPONSE_EXTRACTION_TIMEOUT_MS);
        expect(bindingSignal?.aborted).toBeTrue();
        expect(delivered).toEqual([]);
        expect(completed).toBe(0);
        expect(sends).toBe(1);
        expect(events.filter(event => event === "browser.response_reconciliation")).toHaveLength(1);
        expect(receipts).toEqual([{ id: "fixture-task", secret: "fixture-secret", permit: "fixture-permit", outcome: "confirmed" }]);
      } finally {
        cancel.abort();
        for (const wake of wakes.splice(0)) wake();
        await result;
        clock.mockRestore();
        log.mockRestore();
        if (dirname(resolve(root)) !== resolve(tmpdir()) || !basename(root).startsWith("web2harness-binding-reconciliation-")) {
          throw Error("Unexpected binding fixture directory");
        }
        rmSync(root, { recursive: true, force: true });
      }
    }, 10_000);
  }
}
