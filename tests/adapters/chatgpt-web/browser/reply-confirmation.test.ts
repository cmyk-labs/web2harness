import { expect, spyOn, test } from "bun:test";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { ChatGptWebAdapterError, chatGptResponseFailure } from "../../../../src/adapters/chatgpt-web/adapter-error";
import { ChatGptBrowserWorker } from "../../../../src/adapters/chatgpt-web/browser/browser-worker";
import { COMPACTION_CONTINUATION_PROMPT, NATIVE_OUTPUT_CONTINUATION_PROMPT } from "../../../../src/adapters/chatgpt-web/browser/output-continuation";
import { CODEX_TASK_COMPLETE, replyConfirmationPrompt, replyLeavesTaskOpen, taskCompletion } from "../../../../src/adapters/chatgpt-web/browser/reply-confirmation";
import { chatGptGenerationTransportFailed } from "../../../../src/adapters/chatgpt-web/browser/turn-evidence";
import { ChatGptExternalTurnProgress } from "../../../../src/adapters/chatgpt-web/tools/turn-progress";
import { splitNativeToolCallBlocks } from "../../../../src/adapters/chatgpt-web/tools/native-tool-call-block";

const block = '```codex_tool_calls\n{"calls":[{"type":"function_call","name":"exec_command","arguments":{"cmd":"git status"}}]}\n```';
const tool = { name: "exec_command", description: "Run", parameters: { type: "object" } };

interface Reply { oversized?: boolean; pageCalls?: number; final?: string; limited?: boolean; conversation?: string; network?: string; restriction?: boolean }
interface Fixture {
  reused?: boolean;
  replies: Reply[];
  turn?: Record<string, unknown>;
  mcp?: boolean;
  /** Advances the clock past extraction deadlines, which only no-final rounds wait for. */
  advance?: boolean;
  binding?: (signal: AbortSignal) => Promise<unknown>;
  dom?: Record<string, unknown>;
}

async function run(fixture: Fixture) {
  const root = mkdtempSync(join(tmpdir(), "web2harness-reply-confirmation-"));
  let now = 1_000_000;
  const clock = spyOn(Date, "now").mockImplementation(() => now);
  const ticker = fixture.advance ? setInterval(() => { now += 30_000; }, 2) : undefined;
  const events: Array<{ event: string; detail: any }> = [];
  const log = spyOn(console, "error").mockImplementation((line: unknown) => {
    const prefix = "@web2harness/diagnostic ";
    if (typeof line === "string" && line.startsWith(prefix)) events.push(JSON.parse(line.slice(prefix.length)));
  });
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  try {
    const mcp = fixture.mcp === true;
    const worker: any = ChatGptBrowserWorker.forProvider({ adapter: "chatgpt-web", baseUrl: `browser://${root}`,
      chatgptWeb: { localToolsEnabled: mcp, solAvailable: true, extraHighAvailable: true, useSavedChats: false,
        storageStatePath: join(root, "auth.json"), browserDiagnosticsPath: join(root, "diagnostics") } });
    const sessions: EventEmitter[] = [];
    const absent: any = { filter() { return this; }, last() { return this; }, first() { return this; }, getByText() { return this; },
      getByTestId() { return this; }, getByRole() { return this; }, locator() { return this; }, isVisible: async () => false, count: async () => 0 };
    let wire = "", prompt = "", sends = 0;
    const prompts: string[] = [], delivered: string[] = [], commits: string[] = [];
    const mainFrame = {};
    const page: any = Object.assign(new EventEmitter(), { isClosed: () => false, mainFrame: () => mainFrame,
      url: () => "https://chatgpt.com/?temporary-chat=true", evaluate: async () => ({ complete: true, revision: 1 }),
      locator: () => absent, getByRole: () => absent, getByTestId: () => absent, getByText: () => absent,
      context: () => ({ newCDPSession: async () => {
        const session = Object.assign(new EventEmitter(), { detach: async () => {}, send: async (method: string) =>
          method === "Page.getFrameTree" ? { frameTree: { frame: { id: "owned" } } }
            : method === "Network.streamResourceContent" ? { bufferedData: wire } : {} });
        sessions.push(session); return session;
      } }) });
    worker.prepareChatSurface = async () => ({});
    worker.selectModelAndEffort = async (_page: unknown, _model: string, effort: string) => ({ effort, localTools: mcp });
    worker.captureSubmissionBaseline = async () => ({});
    worker.attachPromptWithCompactionRetry = async (_page: unknown, value: string) => { prompt = value; };
    worker.attachFiles = worker.assertSelectedEffort = async () => {};
    worker.prepareSendMethod = async () => "click";
    worker.requestQueueTarget = async () => ({ request: async (action: string) => action === "send-begin" ? { allowed: true, permit: "permit" } : {} });
    worker.sendAttachedPrompt = async (_page: unknown, _baseline: unknown, _capture: unknown,
      signal: AbortSignal, _progress: unknown, lifecycle: any) => {
      signal.throwIfAborted();
      await lifecycle.onSendActivated();
      const reply = fixture.replies[sends++] ?? {};
      prompts.push(prompt);
      if (reply.restriction) throw new ChatGptWebAdapterError("fixture unusual activity", {
        status: 429, errorType: "rate_limit_error", code: "rate_limit_exceeded", retryable: false,
      });
      if (reply.network) {
        const request = { url: () => "https://chatgpt.com/backend-api/f/conversation", method: () => "POST",
          resourceType: () => "fetch", frame: () => mainFrame, failure: () => ({ errorText: reply.network }) };
        page.emit("request", request); page.emit("requestfailed", request);
        await lifecycle.onSubmitted();
        return "user_turn";
      }
      const conversation = reply.conversation ?? "owned-conversation";
      const user = { id: `u${sends}`, author: { role: "user" }, content: { content_type: "text", parts: [prompt] } };
      const frames: unknown[] = ["v1", { type: "input_message", conversation_id: conversation, input_message: user }];
      let parent = user.id;
      for (let call = 0; call < (reply.pageCalls ?? 0); call++) {
        const id = `c${sends}-${call}`;
        frames.push({ message: { id, author: { role: "assistant" }, channel: "commentary", recipient: "functions.exec",
          content: { content_type: "text", parts: ["PRIVATE_CALL"] }, status: "finished_successfully", end_turn: false,
          metadata: { parent_id: parent, is_visually_hidden_from_conversation: true } }, conversation_id: conversation },
        { message: { id: `${id}-r`, author: { role: "tool" }, channel: null, recipient: "all",
          content: { content_type: "text", parts: ["PRIVATE_RESULT"] }, status: "finished_successfully", end_turn: null,
          metadata: { parent_id: id, is_visually_hidden_from_conversation: true } }, conversation_id: conversation });
        parent = `${id}-r`;
      }
      if (reply.final !== undefined) frames.push({ message: { id: `a${sends}`, author: { role: "assistant" }, channel: "final", recipient: "all",
        content: { content_type: "text", parts: [reply.final] }, status: "finished_successfully", end_turn: !reply.limited,
        metadata: { parent_id: parent, is_complete: !reply.limited, finish_details: { type: reply.limited ? "max_tokens" : "stop" } } }, conversation_id: conversation });
      if (reply.oversized) frames.push({ error_code: "input_too_large", error_reason: "last_user_message", error: "PRIVATE" });
      else frames.push({ type: "message_stream_complete", conversation_id: conversation }, "[DONE]");
      wire = Buffer.from(frames.map(frame => `data: ${frame === "[DONE]" ? frame : JSON.stringify(frame)}\n\n`).join("")).toString("base64");
      for (const session of sessions) {
        session.emit("Network.requestWillBeSent", { frameId: "owned", requestId: `response-${sends}`, request: {
          method: "POST", url: "https://chatgpt.com/backend-api/f/conversation",
          postData: JSON.stringify({ action: "next", messages: [user], ...(sends > 1 ? { conversation_id: "owned-conversation" } : {}) }) } });
        session.emit("Network.responseReceived", { requestId: `response-${sends}`, response: { status: 200, mimeType: "text/event-stream" } });
        session.emit(reply.oversized ? "Network.loadingFailed" : "Network.loadingFinished", { requestId: `response-${sends}`, canceled: reply.oversized });
      }
      await lifecycle.onSubmitted();
      return "response_stream";
    };
    worker.waitForNewAssistantTurn = (...args: unknown[]) => fixture.binding
      ? fixture.binding(args[3] as AbortSignal)
      : new Promise(settle => (args[3] as AbortSignal).addEventListener("abort", () => settle(undefined), { once: true }));
    if (fixture.dom) worker.responseDomSnapshot = async () => fixture.dom;
    const turn = { traceId: "confirmation", modelId: "gpt-5.6-sol", reasoning: "xhigh",
      capabilities: { localToolsEnabled: mcp, solAvailable: true, extraHighAvailable: true },
      ...(mcp ? { externalProgress: new ChatGptExternalTurnProgress(), completionFence: {
        begin: async () => ({ state: "ready", revision: 0 }),
        commit: async (revision: number, answer: string) => { commits.push(answer); return { state: "committed", revision }; },
      } } : { nativeToolDefinitions: [tool], replyConfirmation: {} }),
      queueTicket: { id: "owned", secret: "fixture" },
      prepare: async () => ({ text: "input", images: [], release() {} }), onTextDelta: (text: string) => delivered.push(text),
      ...fixture.turn };
    let outcome: { value?: string; error?: any };
    try { outcome = { value: await worker.runBrowserTurnObserved(turn, undefined, page, fixture.reused === true) }; }
    catch (error) { outcome = { error }; }
    return { ...outcome, prompts, delivered, commits, sends, events };
  } finally {
    if (ticker) clearInterval(ticker);
    clock.mockRestore(); log.mockRestore(); warn.mockRestore();
    if (dirname(resolve(root)) !== resolve(tmpdir()) || !basename(root).startsWith("web2harness-reply-confirmation-")) throw Error("Unexpected fixture directory");
    rmSync(root, { recursive: true, force: true });
  }
}

test("a cancelled oversized submission requests compaction without sending another message", async () => {
  const result = await run({ replies: [{ oversized: true }] });
  expect(result.error).toMatchObject({ status: 400, code: "context_length_exceeded", retryable: false });
  expect(result.sends).toBe(1);
  expect(result.delivered).toEqual([]);
});

const noToolCallPrompt = replyConfirmationPrompt("no_tool_call");
const noFinalPrompt = replyConfirmationPrompt("no_final");

const finalReply = (text: string) => `${text}\n${CODEX_TASK_COMPLETE}`;

test("confirmation prompts name the ways to go on and the token reads in its common forms", () => {
  for (const prompt of [noToolCallPrompt, noFinalPrompt]) {
    expect(prompt).toContain("codex_tool_calls");
    expect(prompt).toContain("says nothing about Codex tools");
  }
  expect(noToolCallPrompt).toContain(CODEX_TASK_COMPLETE);
  expect(noToolCallPrompt).toContain("applies only to your immediate next reply");
  expect(noFinalPrompt).not.toContain(CODEX_TASK_COMPLETE);
  expect(noFinalPrompt).toContain("do not rerun completed calls");
  for (const literal of [`答案\n\n\`${CODEX_TASK_COMPLETE}\`\n`, `答案\n\`\`\`\n${CODEX_TASK_COMPLETE}\n\`\`\``]) {
    expect(taskCompletion(literal)).toEqual({ text: literal, complete: false });
  }
  for (const reply of [finalReply("答案"), `答案\n**${CODEX_TASK_COMPLETE}**`]) {
    expect(taskCompletion(reply)).toEqual({ text: "答案", complete: true });
  }
  expect(taskCompletion(CODEX_TASK_COMPLETE)).toEqual({ text: "", complete: true });
  expect(taskCompletion(`${CODEX_TASK_COMPLETE} 之后还有内容`).complete).toBeFalse();
  expect(taskCompletion(`说明 ${CODEX_TASK_COMPLETE}`).complete).toBeFalse();
  expect(replyLeavesTaskOpen("I will read it")).toBeFalse();
  expect(replyLeavesTaskOpen("I will read it", undefined, 1)).toBeTrue();
  expect(replyLeavesTaskOpen(`Reading\n${block}`)).toBeFalse();
  expect(replyLeavesTaskOpen(finalReply("done"))).toBeFalse();
  expect(replyLeavesTaskOpen("signal id-1", "id-1")).toBeFalse();
});

test("a marker in the reply itself does not end the task", async () => {
  const result = await run({ replies: [{ pageCalls: 1, final: finalReply("尚未读取源码") }, { final: block }] });
  expect(result.value).toBe(block);
  expect(result.prompts).toEqual(["input", noToolCallPrompt]);
});

test("a plan that went to page tools is confirmed into a real Codex tool call", async () => {
  const result = await run({ replies: [{ pageCalls: 12, final: "我先读取源码。" }, { final: block }] });
  expect(result.value).toBe(block);
  expect(result.delivered).toEqual([block]);
  expect(result.prompts).toEqual(["input", noToolCallPrompt]);
  expect(result.events.map(item => item.event)).toContain("browser.reply_confirmation_started");
});

test("ordinary text is delivered without pretending the bridge can certify task quality", async () => {
  const retained = { prepareResume: async () => ({ text: "input", images: [], release() {} }) };
  for (const fixture of [{}, { reused: true, turn: retained }] as Partial<Fixture>[]) {
    const result = await run({ ...fixture, replies: [{ final: "本轮尚未完成，仍需读取源码" }, { final: block }] });
    expect(result.value).toBe("本轮尚未完成，仍需读取源码");
    expect(result.prompts).toEqual(["input"]);
  }
});

test("an ordinary final needs no extra confirmation send", async () => {
  const result = await run({ replies: [{ final: "完整的最终回答" }, { final: `\`${CODEX_TASK_COMPLETE}\`` }] });
  expect(result.value).toBe("完整的最终回答");
  expect(result.delivered).toEqual(["完整的最终回答"]);
  expect(result.sends).toBe(1);
});

test("ordinary answers and code samples keep literal marker lines and exact whitespace", async () => {
  for (const final of [finalReply("verbatim footer"), "text  \n", "`CODEX_TASK_COMPLETE`",
    "```text\nCODEX_TASK_COMPLETE\n```", "Example\n```\nCODEX_TASK_COMPLETE\n```"]) {
    const result = await run({ replies: [{ final }] });
    expect(result.value).toBe(final);
    expect(result.delivered).toEqual([final]);
    expect(result.sends).toBe(1);
  }
});

test("a literal marker without an eligible acknowledgement round is exact output", async () => {
  const result = await run({ turn: { replyConfirmation: undefined }, replies: [{ final: CODEX_TASK_COMPLETE }] });
  expect(result.value).toBe(CODEX_TASK_COMPLETE);
  expect(result.delivered).toEqual([CODEX_TASK_COMPLETE]);
  expect(result.sends).toBe(1);
});

test("an acknowledgement keeps the entire preceding answer, including its literal footer", async () => {
  const original = finalReply("protocol example");
  const result = await run({ replies: [{ pageCalls: 1, final: original }, { final: CODEX_TASK_COMPLETE }] });
  expect(result.value).toBe(original);
  expect(result.delivered).toEqual([original]);
  expect(result.prompts).toEqual(["input", noToolCallPrompt]);
});

test("a correction containing a fenced example is a substantive answer", async () => {
  const example = "Example\n```\nCODEX_TASK_COMPLETE\n```";
  const result = await run({ replies: [{ pageCalls: 1, final: "prior" }, { final: example }] });
  expect(result.value).toBe(example);
  expect(result.delivered).toEqual([example]);
});

test("a stale confirmation token requests the missing answer rather than another acknowledgement", async () => {
  for (const retained of [false, true]) {
    const result = await run({ reused: retained,
      ...(retained ? { turn: { prepareResume: async () => ({ text: "input", images: [], release() {} }) } } : {}),
      replies: [{ final: CODEX_TASK_COMPLETE }, { final: "Complete report after the native tools finished." }],
    });
    expect(result.error).toBeUndefined();
    expect(result.value).toBe("Complete report after the native tools finished.");
    expect(result.delivered).toEqual([result.value!]);
    expect(result.prompts).toEqual(["input", noFinalPrompt]);
    expect(result.sends).toBe(2);
    expect(result.events.find(item => item.event === "browser.reply_confirmation_started")?.detail.confirmationKind).toBe("no_final");
  }
});

test("a stale token repair preserves the choice to request an unexecuted native tool", async () => {
  const result = await run({ replies: [{ final: CODEX_TASK_COMPLETE }, { final: block }] });
  expect(result.value).toBe(block);
  expect(result.delivered).toEqual([block]);
  expect(result.prompts).toEqual(["input", noFinalPrompt]);
  expect(result.sends).toBe(2);
});

test("a token with no answer behind it is reported, not delivered as an empty final", async () => {
  const result = await run({ replies: [{ final: CODEX_TASK_COMPLETE }, { final: CODEX_TASK_COMPLETE }] });
  expect(result.error).toMatchObject({ code: "chatgpt_public_answer_missing" });
  expect(result.delivered).toEqual([]);
  expect(result.prompts).toEqual(["input", noFinalPrompt]);
  expect(result.sends).toBe(2);
});

test("an account restriction during optional confirmation is never swallowed as success", async () => {
  const result = await run({ replies: [{ pageCalls: 1, final: "original answer" }, { restriction: true }] });
  expect(result.error).toMatchObject({ code: "rate_limit_exceeded", retryable: false });
  expect(result.value).toBeUndefined();
  expect(result.sends).toBe(2);
});

test("a failed correction never loses the complete first reply", async () => {
  const result = await run({ replies: [{ pageCalls: 1, final: "完整回答" }, { final: "other", conversation: "foreign" }] });
  expect(result.value).toBe("完整回答");
  expect(result.delivered).toEqual(["完整回答"]);
  expect(result.events.map(item => item.event)).toContain("browser.reply_confirmation_failed");
});

test("the corrective message is bounded: a second open reply is not asked again", async () => {
  const result = await run({ replies: [{ pageCalls: 3, final: "计划一" }, { pageCalls: 3, final: "计划二" }, { final: block }] });
  expect(result.value).toBe("计划二");
  expect(result.sends).toBe(2);
});

test("an acknowledgement retains the prior answer; a substantive correction is not ranked by length", async () => {
  const result = await run({ replies: [{ pageCalls: 1, final: "这是完整的最终回答，包含全部结论" }, { final: CODEX_TASK_COMPLETE }] });
  expect(result.value).toBe("这是完整的最终回答，包含全部结论");
  const rewritten = await run({ replies: [{ pageCalls: 1, final: "这是较长的旧答案但需要修正" }, { final: finalReply("更正答案") }] });
  expect(rewritten.value).toBe("更正答案");
});

const noConfirmation: Array<[string, Fixture, string]> = [
  ["the adapter did not permit a confirmation", { replies: [{ pageCalls: 4, final: "普通回答" }], turn: { replyConfirmation: undefined } }, "普通回答"],
  ["the reply is a context resynchronization signal", { replies: [{ pageCalls: 4, final: "普通回答 id-1" }],
    turn: { replyConfirmation: { contextResyncId: "id-1" } } }, "普通回答 id-1"],
];
for (const [name, fixture, delivered] of noConfirmation) test(`no corrective message when ${name}`, async () => {
  const result = await run(fixture);
  expect(result.sends).toBe(1);
  expect(result.delivered).toEqual([delivered]);
});

test("a reply that already contains a tool block is never asked to confirm itself", async () => {
  const result = await run({ replies: [{ pageCalls: 8, final: `读取中\n${block}` }] });
  expect(result.value).toBe(`读取中\n${block}`);
  expect(result.sends).toBe(1);
});

test("a round that ended without a final is recovered once instead of failing the task", async () => {
  const result = await run({ advance: true, replies: [{ pageCalls: 5 }, { final: block }] });
  expect(result.value).toBe(block);
  expect(result.delivered).toEqual([block]);
  expect(result.prompts).toEqual(["input", noFinalPrompt]);
});

test("the recovered reply may finish the task", async () => {
  const result = await run({ advance: true, replies: [{ pageCalls: 5 }, { final: finalReply("最终回答") }] });
  expect(result.value).toBe("最终回答");
});

test("an empty public final after page tools is the same missing answer", async () => {
  const result = await run({ advance: true, replies: [{ pageCalls: 3, final: " " }, { final: "最终回答" }] });
  expect(result.value).toBe("最终回答");
  expect(result.prompts).toEqual(["input", noFinalPrompt]);
});

test("a second missing final reports the truthful failure after exactly one corrective message", async () => {
  const result = await run({ advance: true, replies: [{ pageCalls: 5 }, { pageCalls: 2 }] });
  expect(result.error).toMatchObject({ code: "chatgpt_public_answer_missing", retryable: false });
  expect(result.sends).toBe(2);
  expect(result.delivered).toEqual([]);
});

test("the completion line alone cannot stand in for a missing answer", async () => {
  const result = await run({ advance: true, replies: [{ pageCalls: 5 }, { final: CODEX_TASK_COMPLETE }] });
  expect(result.error).toMatchObject({ code: "chatgpt_public_answer_missing" });
  expect(result.delivered).toEqual([]);
});

test("a thoughts-only round without page tools gets the same single corrective message", async () => {
  const result = await run({ advance: true, replies: [{}, { final: block }] });
  expect(result.value).toBe(block);
  expect(result.prompts).toEqual(["input", noFinalPrompt]);
});

test("a compaction without a public answer is asked once for its summary", async () => {
  const compaction = { compaction: true, replyConfirmation: undefined };
  const result = await run({ advance: true, turn: compaction, replies: [{}, { final: "检查点摘要" }] });
  expect(result.value).toBe("检查点摘要");
  expect(result.delivered).toEqual(["检查点摘要"]);
  expect(result.prompts).toEqual(["input", replyConfirmationPrompt("no_summary")]);
  const missing = await run({ advance: true, turn: compaction, replies: [{}, {}] });
  expect(missing.error).toMatchObject({ code: "chatgpt_public_answer_missing" });
  expect(missing.sends).toBe(2);
});

test("a round without a native tool turn is reported, not confirmed", async () => {
  const result = await run({ advance: true, replies: [{}], turn: { replyConfirmation: undefined } });
  expect(result.error).toMatchObject({ code: "chatgpt_public_answer_missing" });
  expect(result.sends).toBe(1);
});

test("a truncated native reply may finish with a complete Codex tool block", async () => {
  const result = await run({ replies: [{ final: "先说明", limited: true }, { final: `\n${block}` }] });
  expect(result.value).toBe(`先说明\n${block}`);
  expect(result.prompts).toEqual(["input", NATIVE_OUTPUT_CONTINUATION_PROMPT]);
});

test("a block that opens a continuation is not left inside the truncated line", async () => {
  const result = await run({ replies: [{ final: "报告写到一半", limited: true }, { final: block }] });
  expect(result.value).toBe(`报告写到一半\n${block}`);
  expect(splitNativeToolCallBlocks(result.value!).blocks).toHaveLength(1);
});

test("a truncated compaction summary continues and is delivered only when whole", async () => {
  const result = await run({ turn: { compaction: true, replyConfirmation: undefined },
    replies: [{ final: "摘要一", limited: true }, { final: "摘要二", limited: true }, { final: "摘要三" }] });
  expect(result.value).toBe("摘要一摘要二摘要三");
  expect(result.delivered).toEqual(["摘要一摘要二摘要三"]);
  expect(result.prompts).toEqual(["input", COMPACTION_CONTINUATION_PROMPT, COMPACTION_CONTINUATION_PROMPT]);
});

test("a compaction that stops making progress publishes nothing as complete", async () => {
  const result = await run({ turn: { compaction: true, replyConfirmation: undefined },
    replies: [{ final: "摘要", limited: true }, { final: "摘要", limited: true }, { final: "不应发送" }] });
  expect(result.error).toMatchObject({ name: "ChatGptIncompleteResponse", reason: "max_output_tokens" });
  expect(result.sends).toBe(2);
  expect(result.delivered).toEqual([]);
});

test("an empty continuation of a compaction asks once more and keeps its segments", async () => {
  const result = await run({ advance: true, turn: { compaction: true, replyConfirmation: undefined },
    replies: [{ final: "摘要一", limited: true }, {}, { final: "摘要二" }] });
  expect(result.value).toBe("摘要一摘要二");
  expect(result.prompts).toEqual(["input", COMPACTION_CONTINUATION_PROMPT, COMPACTION_CONTINUATION_PROMPT]);
});

test("every continuation of a compaction restarts its stage timer", async () => {
  let submitted = 0;
  const result = await run({ turn: { compaction: true, replyConfirmation: undefined, onSubmitted: () => { submitted++; } },
    replies: [{ final: "摘要一", limited: true }, { final: "摘要二", limited: true }, { final: "摘要三" }] });
  expect(result.value).toBe("摘要一摘要二摘要三");
  expect(submitted).toBe(3);
});

test("a compaction summary cannot execute a tool block through its continuation", async () => {
  const result = await run({ turn: { compaction: true, replyConfirmation: undefined },
    replies: [{ final: "摘要", limited: true }, { final: `\n${block}` }] });
  expect(result.error).toMatchObject({ name: "ChatGptIncompleteResponse", reason: "continuation_failed" });
  expect(result.delivered).toEqual([]);
});

test("retained MCP compaction keeps its broker handoff and is not continued as prose", async () => {
  const result = await run({ mcp: true, turn: { compaction: true }, replies: [{ final: "摘要", limited: true }] });
  expect(result.error).toMatchObject({ name: "ChatGptIncompleteResponse", reason: "max_output_tokens" });
  expect(result.sends).toBe(1);
});

const unsupportedDom = { responsePresent: true, contentState: "unsupported", contentReason: "semantic_component_unsupported",
  visibleText: "rendered", markdownSegments: [], traceBlocks: [], completionActionVisible: true, stoppedThinkingVisible: false };
const renderedLocator: any = { filter() { return this; }, last() { return this; }, getByText() { return this; },
  getByTestId() { return this; }, isVisible: async () => false };
const renderedTurn = async () => ({ identity: "turn", locator: renderedLocator, acceptedTurnIdentities: new Set() });

test("MCP delivers the proved stream answer when the DOM has a component it cannot extract", async () => {
  const result = await run({ mcp: true, replies: [{ final: "校验过的回答" }], binding: renderedTurn, dom: unsupportedDom });
  expect(result.error).toBeUndefined();
  expect(result.value).toBe("校验过的回答");
  expect(result.commits).toEqual(["校验过的回答"]);
  expect(result.delivered).toEqual(["校验过的回答"]);
});

test("MCP keeps the extraction failure when the stream proved no answer", async () => {
  const result = await run({ mcp: true, replies: [{ final: "未完成", limited: true }], binding: renderedTurn,
    dom: unsupportedDom, turn: { compaction: false, completionFence: undefined, externalProgress: undefined } });
  expect(result.error).toBeDefined();
  expect(result.commits).toEqual([]);
});

test("a request that failed on the network is not reported as a missing DOM turn", async () => {
  const missing = async () => { throw chatGptResponseFailure("chatgpt_assistant_turn_missing"); };
  const timeout = await run({ mcp: true, binding: missing, replies: [{ network: "net::ERR_TIMED_OUT" }] });
  expect(timeout.error).toMatchObject({ code: "chatgpt_request_network_failed", retryable: false });
  const aborted = await run({ mcp: true, binding: missing, replies: [{ network: "net::ERR_ABORTED" }] });
  expect(aborted.error).toMatchObject({ code: "chatgpt_assistant_turn_missing" });
});

test("generation transport classification ignores page aborts and finished streams", () => {
  const failed = (networkFailure: string) => ({ events: [{ resourceKind: "conversation", event: "failed", networkFailure }] });
  expect(chatGptGenerationTransportFailed(failed("timeout"), { streams: [] })).toBeTrue();
  expect(chatGptGenerationTransportFailed(failed("other"), { streams: [{ done: false }] })).toBeTrue();
  expect(chatGptGenerationTransportFailed(failed("aborted"), { streams: [] })).toBeFalse();
  expect(chatGptGenerationTransportFailed(failed("timeout"), { streams: [{ done: true }] })).toBeFalse();
  expect(chatGptGenerationTransportFailed({ events: [{ resourceKind: "script", event: "failed", networkFailure: "timeout" }] }, { streams: [] })).toBeFalse();
});
