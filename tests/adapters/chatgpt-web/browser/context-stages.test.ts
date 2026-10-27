import { expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { ChatGptBrowserWorker } from "../../../../src/adapters/chatgpt-web/browser/browser-worker";
import { ChatGptResponseStream } from "../../../../src/adapters/chatgpt-web/browser/response-stream";
import { stagedContextAcknowledgement } from "../../../../src/adapters/chatgpt-web/prompt/staged-context";

// Staged context parts through the worker's own send boundary, with deterministic page and queue
// transports. Live ChatGPT behavior of the parts is DEV acceptance, not this fixture.
type Reply = "ack" | "other" | "unobservable" | "rejected" | "unconfirmed";

async function run(replies: Reply[], { queue = true } = {}) {
  const root = mkdtempSync(join(tmpdir(), "web2harness-context-stages-"));
  const worker: any = ChatGptBrowserWorker.forProvider({ adapter: "chatgpt-web", baseUrl: `browser://${root}`, chatgptWeb: {
    localToolsEnabled: false, solAvailable: true, extraHighAvailable: true, proAvailable: true,
    storageStatePath: join(root, "auth.json"), browserDiagnosticsPath: join(root, "diagnostics") } });
  const efforts: string[] = [], attached: string[] = [], queueCalls: Array<[string, any]> = [], usage: string[] = [];
  let assistantTurns = 0, activations = 0, current = -1;
  const page: any = { isClosed: () => false, evaluate: async () => ({ assistantTurns, stopButtons: 0 }) };
  worker.selectModelAndEffort = async (_page: unknown, _model: string, effort: string) => {
    efforts.push(effort); return { effort, localTools: false, thinkEnabled: false, usageModel: "instant" };
  };
  worker.captureSubmissionBaseline = async () => ({});
  worker.attachPromptWithCompactionRetry = async (_page: unknown, text: string) => { attached.push(text); current++; };
  worker.assertSelectedEffort = async () => {};
  worker.prepareSendMethod = async () => "click";
  worker.requestQueueTarget = async () => ({ request: async (action: string, input: any) => {
    queueCalls.push([action, input]);
    return action === "send-begin" ? { allowed: true, permit: `permit-${queueCalls.length}` } : { acknowledged: true };
  } });
  let accepted = false;
  worker.sendAttachedPrompt = async (_page: unknown, _baseline: unknown, _capture: unknown, _signal: unknown, _progress: unknown, lifecycle: any) => {
    await lifecycle.onSendActivated();
    if (replies[current] === "unconfirmed") throw new Error("fixture send observation lost");
    accepted = true;
    await lifecycle.onSubmitted();
    assistantTurns++;
    return "response_stream";
  };
  const spies = [
    spyOn(ChatGptResponseStream.prototype, "attach").mockImplementation(async () => {}),
    spyOn(ChatGptResponseStream.prototype, "detach").mockImplementation(async () => {}),
    spyOn(ChatGptResponseStream.prototype, "activate").mockImplementation(() => { activations++; accepted = false; }),
    spyOn(ChatGptResponseStream.prototype, "submissionAccepted").mockImplementation(() => accepted),
  ];
  spies.push(spyOn(ChatGptResponseStream.prototype, "result").mockImplementation(() => {
    const reply = replies[current]!, parts = replies.length + 1;
    if (reply === "ack") return { state: "complete", text: stagedContextAcknowledgement(current + 1, parts), messageId: "m", conversationId: "c" };
    if (reply === "other") return { state: "complete", text: "Starting the task now.", messageId: "m", conversationId: "c" };
    if (reply === "rejected") return { state: "rejected", reason: "response_upstream_error" };
    return { state: "rejected", reason: "response_body_unavailable", kind: "unavailable" };
  }) as any);
  let sendActivated = 0;
  const turn = { traceId: "stages", modelId: "gpt-5.6-sol", reasoning: "high", onSendActivated: async () => { sendActivated++; },
    ...(queue ? { queueTicket: { id: "task", secret: "secret" } } : {}) };
  const usageWrites: Promise<void>[] = [];
  const stages = replies.map((_reply, index) => `stage ${index + 1}`);
  try {
    const result = await worker.sendContextStages(page, turn, stages, { capabilities: {}, trackUsage: true, captureDiagnostic: async () => {},
      usageFor: async (mode: any) => ({ activate() {}, submitted: async () => { usage.push(mode.effort); } }), usageWrites })
      .then(() => undefined, (error: unknown) => error);
    await Promise.all(usageWrites);
    return { error: result as any, efforts, attached, queueCalls, usage, sendActivated, activations, stages };
  } finally {
    for (const spy of spies) spy.mockRestore();
    if (dirname(resolve(root)) !== resolve(tmpdir()) || !basename(root).startsWith("web2harness-context-stages-")) throw Error("Unexpected fixture directory");
    rmSync(root, { recursive: true, force: true });
  }
}

test("each part is sent in order at low effort under its own permit, usage receipt and acknowledgement", async () => {
  const r = await run(["ack", "other"]);
  expect(r.error).toBeUndefined();
  expect(r.attached).toEqual(r.stages);
  expect(r.efforts).toEqual(["low", "low"]);
  expect(r.activations).toBe(2);
  expect(r.sendActivated).toBe(1);
  expect(r.usage).toEqual(["low", "low"]);
  expect(r.queueCalls.filter(([action]) => action === "send-end").map(([, input]) => input.outcome)).toEqual(["staged", "staged"]);
  expect(r.queueCalls.filter(([action]) => action === "send-begin")).toHaveLength(2);
});

test("an unobservable reply completes from the page's assistant turn state", async () => {
  const r = await run(["unobservable"], { queue: false });
  expect(r.error).toBeUndefined();
  expect(r.queueCalls).toEqual([]);
});

test("a failed part reply stops before the task message", async () => {
  const r = await run(["ack", "rejected", "ack"]);
  expect(r.error).toMatchObject({ code: "chatgpt_context_stage_failed", retryable: false });
  expect(r.attached).toEqual(["stage 1", "stage 2"]);
});

test("a part sent without confirmation reports an unknown outcome and stops", async () => {
  const r = await run(["unconfirmed"]);
  expect(r.error).toMatchObject({ code: "chatgpt_send_outcome_unknown", retryable: false });
  expect(r.queueCalls.filter(([action]) => action === "send-end").map(([, input]) => input.outcome)).toEqual(["unknown"]);
  expect(r.usage).toEqual([]);
});
