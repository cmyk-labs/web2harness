import { expect, test } from "bun:test";
import { compileChatGptWebPrompt } from "../../../../src/adapters/chatgpt-web/prompt/compile";
import { stageReplyExpected, stagedContextAcknowledgement } from "../../../../src/adapters/chatgpt-web/prompt/staged-context";
import { parseRequest } from "../../../../src/responses/parser";

const capabilities = { nativeToolsEnabled: true, localToolsEnabled: false, solAvailable: true, extraHighAvailable: true, proAvailable: true };
const tools = [{ type: "custom", name: "exec", description: "Run", format: { type: "text" } }];
const request = (extra: Record<string, unknown> = {}) => parseRequest({
  model: "gpt-5.6-sol", instructions: "original", input: [{ role: "user", content: "first" }], tools, parallel_tool_calls: false, ...extra,
});
const options = { conversationOpening: true, contextResyncId: "resync-1" };

test("no-call policy suppresses native action instructions on full and appended rounds", () => {
  for (const controls of [{ tools: [] }, { tool_choice: "none" }, { tool_choice: { type: "allowed_tools", mode: "auto", tools: [] } }]) {
    const parsed = request(controls);
    for (const appended of [false, true]) {
      if (appended) parsed.context.sourceContinuation = { prefixItems: 1, prefixHash: "hash", unchanged: ["instructions"] };
      const compiled = compileChatGptWebPrompt(parsed, capabilities, undefined, { ...options, nativeToolCallCorrection: "reissue-now" });
      expect(compiled.opening).toBeUndefined();
      expect(compiled.text).toContain("Do not request Codex tools");
      expect(compiled.text).not.toMatch(/every reply must contain|Write the next Codex|holds? exactly one call|reissue-now|answer or tool calls/);
      expect(compiled.text).toContain("resync-1");
    }
  }
});

test("named and required native choices survive the opening and append reminders", () => {
  const ref = { type: "custom", name: "exec" };
  for (const choice of [ref, "required", { type: "allowed_tools", mode: "required", tools: [ref] }]) {
    const parsed = request({ tool_choice: choice });
    const opening = compileChatGptWebPrompt(parsed, capabilities, undefined, options);
    expect(opening.opening).toBeTrue();
    parsed.context.sourceContinuation = { prefixItems: 1, prefixHash: "hash", unchanged: ["instructions", "tools"] };
    for (const text of [opening.stages![0]!, opening.text, compileChatGptWebPrompt(parsed, capabilities, undefined, options).text]) {
      expect(text).toContain("tool_choice requires a call");
      if (choice === ref) expect(text).toContain('"name":"exec"');
      if (typeof choice === "object" && "tools" in choice) expect(text).toContain("allowed_tools");
    }
  }
});

test("a new conversation takes its context first and the instruction as a short last message", () => {
  const compiled = compileChatGptWebPrompt(request(), capabilities, undefined, options);
  expect(compiled.opening).toBeTrue();
  expect(compiled.stages).toHaveLength(1);
  const context = compiled.stages![0]!;
  expect(context).toContain('"content":"first"');
  expect(context).toContain("codex_tool_calls");
  expect(context).toContain("do not act on it yet");
  expect(stageReplyExpected(context, "ACK\n")).toBeTrue();
  expect(stageReplyExpected(context, "Starting now")).toBeFalse();
  expect(compiled.text).toContain("Continue the Codex task now");
  expect(compiled.text).toContain("resync-1");
  expect(compiled.text).toContain("a block holds exactly one call");
  expect(compiled.text).not.toContain("codex_context_json");
  expect(compiled.text.length).toBeLessThan(1_500);
});

test("a context part still expects its own acknowledgement", () => {
  const ack = stagedContextAcknowledgement(1, 2);
  expect(stageReplyExpected(`part\nReply with exactly: ${ack}`, ` ${ack}\n`)).toBeTrue();
  expect(stageReplyExpected(`part\nReply with exactly: ${ack}`, "ACK")).toBeFalse();
});

test("only a new conversation with tools and without attachments is split", () => {
  const single = (compiled: ReturnType<typeof compileChatGptWebPrompt>) => compiled.opening === undefined && compiled.stages === undefined;
  expect(single(compileChatGptWebPrompt(request(), capabilities))).toBeTrue();
  expect(single(compileChatGptWebPrompt(request({ tool_choice: "none" }), capabilities, undefined, options))).toBeTrue();
  expect(single(compileChatGptWebPrompt(request({ tools: [] }), capabilities, undefined, options))).toBeTrue();
  const appended = request();
  appended.context.sourceContinuation = { prefixItems: 1, prefixHash: "hash" };
  expect(single(compileChatGptWebPrompt(appended, capabilities, undefined, options))).toBeTrue();
  const compaction = request();
  compaction._compactionRequest = true;
  expect(single(compileChatGptWebPrompt(compaction, capabilities, undefined, options))).toBeTrue();
  const image = request({ input: [{ role: "user", content: [{ type: "input_image", image_url: "data:image/png;base64,AAAA" }] }] });
  expect(single(compileChatGptWebPrompt(image, capabilities, undefined, options))).toBeTrue();
});

test("a context beyond one low-effort message is staged and still ends with the instruction", () => {
  const large = request({ input: Array.from({ length: 12 }, (_, index) => ({ role: "user", content: `${index} ${"alpha ".repeat(16_000)}` })) });
  const compiled = compileChatGptWebPrompt(large, capabilities, undefined, { ...options, stagedContext: true });
  expect(compiled.opening).toBeTrue();
  expect(compiled.stages!.length).toBeGreaterThan(1);
  expect(compiled.stages!.length).toBeLessThan(6);
  expect(compiled.stages!.at(-1)).toContain("do not act on it yet");
  expect(compiled.text).toContain("Continue the Codex task now");
});
