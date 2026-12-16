import { expect, test } from "bun:test";
import { parseRequest } from "../../../../src/responses/parser";
import { buildCompactV1Output, COMPACT_PROMPT, encodeCompactionSummary, extractCompactUserMessages, SUMMARY_PREFIX } from "../../../../src/responses/compaction";
import { compileChatGptWebPrompt, type CompiledChatGptWebPrompt } from "../../../../src/adapters/chatgpt-web/prompt/compile";
import { extractChatGptTurnUserRevision } from "../../../../src/adapters/chatgpt-web/prompt/environment";
import { chatGptConversationKey, rememberRetainedConversationSource, retainedConversationResumeRequest } from "../../../../src/adapters/chatgpt-web/conversation/conversation-key";

// A bounded review task, not an assertion that a model actually performed the review.
const task = "Inspect fixture.ts and fixture.test.ts. Cite both files; distinguish passed, failed and unexecuted checks. "
  + "Read beyond truncated output before claiming full coverage. Collect all three child results before reporting completion.\r\n"
  + "Keep `literal` code, <expected> & <actual>, 中文 and \\paths intact; do not edit files or commit.";
const instructions = "Complete the user's bounded task and preserve its explicit constraints. Report evidence gaps.";
const developer = "Read-only review: no writes, no production access, no Git commits. A child's plan is not a completed review.";
const warning = "Warning: truncated output (original token count: 34843)\nTotal output lines: 900\nfixture.ts:1 visible prefix";
const capabilities = { nativeToolsEnabled: true, localToolsEnabled: false, solAvailable: true, extraHighAvailable: true, proAvailable: false };
const tools = [{ type: "namespace", name: "functions", tools: [
  { type: "function", name: "exec_command", description: "Read a bounded fixture", parameters: { type: "object" } },
  { type: "custom", name: "exec", description: "Original native Code Mode" },
] }];
const message = (id: string, role: string, text: string) => ({ type: "message", id, role, content: [{ type: "input_text", text }] });
const sourceInput = () => [
  message("developer", "developer", developer), message("task", "user", task),
  { type: "function_call", name: "exec_command", namespace: "functions", call_id: "read_fixture", arguments: '{"cmd":"read fixture","max_output_tokens":1000}' },
  // The textual warning is a native presentation shape; the extra structural fields are
  // synthetic metadata probes, not a claim that every native tool supplies these fields.
  { type: "function_call_output", call_id: "read_fixture", output: warning, is_error: false,
    truncated: true, original_token_count: 34843, output_metadata: { next_line: 101, omitted_lines: 800 } },
  { type: "custom_tool_call", name: "exec", namespace: "functions", call_id: "custom_fixture", input: "text(await tools.fixture_read({start: 101}));" },
  { type: "custom_tool_call_output", call_id: "custom_fixture", output: [{ type: "input_text",
    text: JSON.stringify({ output: "fixture.test.ts:1 assertion", truncated: true, original_token_count: 2000, exit_code: 0 }),
    annotations: { fixture: "retain block metadata" } }], is_error: false },
  message("next", "user", "Continue the same task. Read the omitted lines and wait for every child result."),
];
const body = (input: unknown[] = sourceInput()) => ({ model: "gpt-5.6-sol", reasoning: { effort: "low" },
  instructions, input, tools, text: { verbosity: "high" }, parallel_tool_calls: false });
function context(compiled: CompiledChatGptWebPrompt): Record<string, any> {
  const json = compiled.contextFile?.text ?? compiled.text.split("<codex_context_json>\n")[1]?.split("\n</codex_context_json>")[0];
  if (json === undefined) throw new Error("Missing canonical context");
  return JSON.parse(json);
}
const protocol = (compiled: CompiledChatGptWebPrompt) => compiled.text.split("<codex_bridge_protocol>\n")[1]!.split("\n</codex_bridge_protocol>")[0]!;

test("native compilation retains the task, constraints, output truncation evidence and call associations", () => {
  const original = body(), before = structuredClone(original);
  const parsed = parseRequest(original);
  const compiled = compileChatGptWebPrompt(parsed, capabilities);
  expect(context(compiled)).toMatchObject({ instructions, input: original.input, tools,
    controls: { text: { verbosity: "high" }, parallel_tool_calls: false, reasoning: { effort: "low" } } });
  expect(context(compiled).input).toEqual(original.input);
  expect(context(compiled).input[3]).toMatchObject({ call_id: "read_fixture", truncated: true,
    original_token_count: 34843, output: warning, is_error: false });
  expect(JSON.parse(context(compiled).input[5].output[0].text)).toMatchObject({ truncated: true, exit_code: 0 });
  expect(original).toEqual(before);
  expect(parsed.context.source?.input).toEqual(before.input);
});

test("context-file transport retains beginning, middle and end requirements and truncated metadata", () => {
  const input = sourceInput();
  input.splice(3, 0, message("large-evidence", "developer", "BEGIN_EVIDENCE\n" + "fixture line\n".repeat(24_000) + "END_EVIDENCE"));
  const parsed = parseRequest(body(input));
  const inline = compileChatGptWebPrompt(parsed, capabilities);
  const file = compileChatGptWebPrompt(parsed, capabilities, undefined, { experimentalContextFiles: true });
  expect(file.contextFile).toBeDefined();
  expect(file.contextFile!.text).toBe(inline.text.split("<codex_context_json>\n")[1]!.split("\n</codex_context_json>")[0]);
  expect(context(file).input).toEqual(input);
  expect(context(file).instructions).toBe(instructions);
  expect(file.trimmedCompactionMessages).toBeUndefined();
  expect(file.text).toContain("Read the entire file, including its beginning, middle and end");
  expect(file.text).toContain("cannot be read completely");
});

for (const compact of [false, true]) test(`whole-record staging preserves task and truncation evidence (compaction=${compact})`, () => {
  const input = sourceInput();
  input.splice(2, 0, ...Array.from({ length: 8 }, (_, i) => message(`evidence-${i}`, "developer", `record ${i}\n` + "line\n".repeat(6_000))));
  const parsed = parseRequest(body(input));
  if (compact) parsed._compactionRequest = true;
  const compiled = compileChatGptWebPrompt(parsed, capabilities, undefined, { stagedContext: true, experimentalContextFiles: true });
  expect(compiled.contextFile).toBeUndefined();
  expect(compiled.stages?.length).toBeGreaterThan(0);
  const prefix = compiled.stages!.flatMap(stage => JSON.parse(stage.split("\n")[1]!).records);
  const final = context(compiled);
  expect([...prefix, ...final.input]).toEqual(input);
  expect(final.instructions).toBe(instructions);
  expect(final.controls.text).toEqual({ verbosity: "high" });
  expect(parsed.context.source?.input).toEqual(input);
  expect(compiled.trimmedCompactionMessages).toBeUndefined();
  expect(protocol(compiled).includes(COMPACT_PROMPT)).toBe(compact);
});

test("a verified retained prefix plus new results preserves the entire task and rebuilds after edits", () => {
  const scope = "w7-task-evidence-prefix";
  const metadata = { "x-codex-turn-metadata": JSON.stringify({ thread_id: scope, turn_id: "turn-fixture" }) };
  const input = sourceInput();
  const first = parseRequest({ ...body(input.slice(0, 3)), client_metadata: metadata });
  const key = chatGptConversationKey(first, scope)!;
  const firstContext = context(compileChatGptWebPrompt(first, capabilities));
  rememberRetainedConversationSource(first, scope, key);
  const next = parseRequest({ ...body(input), client_metadata: metadata });
  expect(chatGptConversationKey(next, scope)).toBe(key);
  const resumed = retainedConversationResumeRequest(next, key)!;
  const resumedContext = context(compileChatGptWebPrompt(resumed, capabilities));
  expect(resumedContext.transport_context).toEqual({ mode: "append", prefix_items: 3 });
  expect([...firstContext.input, ...resumedContext.input]).toEqual(input);
  expect(resumedContext.instructions).toBe(instructions);
  expect(resumedContext.controls.parallel_tool_calls).toBe(false);
  const changed = parseRequest({ ...body(input), instructions: instructions + " Read one more assertion.", client_metadata: metadata });
  expect(retainedConversationResumeRequest(changed, key)).toBe(changed);
  expect(context(compileChatGptWebPrompt(changed, capabilities)).input).toEqual(input);
  expect(next.context.source?.input).toEqual(input);
});

test("compaction receives the original evidence and replays a supplied summary without shortening the next task", () => {
  const input = sourceInput(), parsed = parseRequest(body(input));
  parsed._compactionRequest = true;
  const compact = compileChatGptWebPrompt(parsed, capabilities);
  expect(context(compact).input).toEqual(input);
  expect(protocol(compact)).toContain(COMPACT_PROMPT);
  expect(protocol(compact)).not.toContain("fenced codex_tool_calls");
  // This supplied summary proves transport fidelity only, not a model's summarization quality.
  const summary = `Current task: ${task}\nConstraints: ${developer}\nEvidence: ${warning}\nStill required: lines 101 onward and all three child reports.`;
  const v1 = buildCompactV1Output(extractCompactUserMessages(input), summary);
  expect(v1.at(-1)).toEqual({
    type: "message", role: "user", content: [{ type: "input_text", text: `${SUMMARY_PREFIX}\n${summary}` }],
  });
  for (const restoredInput of [v1, [input[0], input[1], { type: "compaction", encrypted_content: encodeCompactionSummary(summary) }]]) {
    const resumed = compileChatGptWebPrompt(parseRequest(body(restoredInput)), capabilities);
    expect(context(resumed).input).toEqual(restoredInput);
    expect(context(resumed).instructions).toBe(instructions);
    if (restoredInput === v1) expect(context(resumed).input.at(-1).content[0].text).toBe(`${SUMMARY_PREFIX}\n${summary}`);
    else expect(context(resumed).transport_decoded).toEqual([{ input_index: 2, type: "compaction", value: summary }]);
    expect(protocol(resumed)).not.toContain(COMPACT_PROMPT);
  }
});

test("child task instructions and parent result messages retain roles, recipients and incomplete-work evidence", () => {
  const childTask = { type: "agent_message", id: "task-child", author: "/root", recipient: "/root/reviewer",
    content: [{ type: "input_text", text: task }], internal_chat_message_metadata_passthrough: { turn_id: "child-turn" } };
  const childResult = { type: "agent_message", id: "result-child", author: "/root/reviewer", recipient: "/root",
    content: [{ type: "input_text", text: "I plan to inspect the two files. No code was read and no checks were run." }] };
  const input = [message("inherited", "user", "Parent's bounded review goal"), message("constraints", "developer", developer), childTask,
    ...sourceInput().slice(2, 6), { ...childResult, id: "nested-reply", author: "/root/reviewer/worker", recipient: "/root/reviewer" }];
  const child = parseRequest({ ...body(input), client_metadata: { "x-codex-turn-metadata": JSON.stringify({
    request_kind: "turn", thread_id: "child-w7", turn_id: "child-turn", parent_thread_id: "parent-w7",
    agent_name: "/root/reviewer", subagent_kind: "thread_spawn",
  }) } });
  expect(extractChatGptTurnUserRevision(child)).toEqual(childTask.content);
  expect(context(compileChatGptWebPrompt(child, capabilities)).input).toEqual(input);
  expect(child.context.messages.filter(item => item.role === "agentMessage")).toHaveLength(2);
  const parentInput = [message("parent-task", "user", task), childResult,
    { type: "function_call_output", call_id: "wait-child", output: JSON.stringify({ status: "completed", message: childResult.content[0]!.text }), is_error: false }];
  const parent = context(compileChatGptWebPrompt(parseRequest(body(parentInput)), capabilities));
  expect(parent.input).toEqual(parentInput);
  expect(JSON.parse(parent.input[2].output).status).toBe("completed");
  // The transport does not invent evidence or rewrite the native completed status based on prose.
  expect(parent.input[1].content[0].text).toContain("No code was read");
});

test("desktop delegation keeps escaped task instructions and attribution without promoting tool-result roles", () => {
  const escaped = task.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
  const delegated = { type: "function_call_output", id: "desktop-task", name: "send_message_to_thread", namespace: "codex_app",
    output: `<codex_delegation><source_thread_id>parent-w7</source_thread_id><input>${escaped}</input></codex_delegation>`,
    internal_chat_message_metadata_passthrough: { turn_id: "delegated-turn" } };
  const input = [message("old-task", "user", "Earlier request"), delegated];
  const parsed = parseRequest({ ...body(input), client_metadata: { "x-codex-turn-metadata": JSON.stringify({ thread_id: "delegated-w7", turn_id: "delegated-turn" }) } });
  expect(extractChatGptTurnUserRevision(parsed)).toBe(delegated.output);
  expect(context(compileChatGptWebPrompt(parsed, capabilities)).input).toEqual(input);
});

test("normal transport adds no forced short-answer instruction and preserves explicit verbosity", () => {
  for (const verbosity of ["low", "high"] as const) {
    const parsed = parseRequest({ ...body(), text: { verbosity } });
    const compiled = compileChatGptWebPrompt(parsed, capabilities), bridge = protocol(compiled);
    expect(context(compiled).controls.text).toEqual({ verbosity });
    expect(context(compiled).input).toEqual(sourceInput());
    expect(bridge).toContain("Answer with the detail the task requires");
    expect(bridge).not.toContain("keep the final answer focused");
    expect(bridge).not.toContain("Keep every reply");
    expect(bridge).not.toContain("A reply cut off at that limit is rejected, not delivered");
    expect(bridge).not.toContain(COMPACT_PROMPT);
    // Legacy normalized contexts carry the native explicit verbosity through a textual contract.
    const normalized = { ...parsed, context: { ...parsed.context, source: undefined } };
    const normalizedBridge = protocol(compileChatGptWebPrompt(normalized, capabilities));
    expect(normalizedBridge).toContain(`Codex requested ${verbosity} response verbosity`);
    if (verbosity === "low") expect(normalizedBridge).toContain("still satisfying every explicit requirement");
  }
});
