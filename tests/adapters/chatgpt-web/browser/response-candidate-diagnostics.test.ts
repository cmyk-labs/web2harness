import { expect, test } from "bun:test";
import { ChatGptResponseSource } from "../../../../src/adapters/chatgpt-web/browser/response-source";
import { responseCandidateDiagnostics, responsePageToolCalls, responseServerModels, responseUnsupportedEventDiagnostics, type ResponseCandidateStructure } from "../../../../src/adapters/chatgpt-web/browser/response-candidate-diagnostics";
import { responseSemanticKeys } from "../../../../src/adapters/chatgpt-web/browser/response-notifications";
import { replayChatGptResponseEvidence } from "../../../../src/adapters/chatgpt-web/browser/response-replay";
import { safeDetail } from "../../../../launcher/shared/diagnostic-event.cjs";
import { parentMissingFinal, childMissingFinal } from "../../../fixtures/chatgpt-missing-final-2026-10-22";

type Event = { event: string; value: unknown };
function project(binding: { userMessageId: string; conversationId?: string }, events: Event[], chunk = 17) {
  const source = new ChatGptResponseSource(binding, true);
  const bytes = Buffer.from(events.map(({ event, value }) =>
    `event: ${event}\ndata: ${value === "[DONE]" ? value : JSON.stringify(value)}\n\n`).join(""));
  for (let offset = 0; offset < bytes.length; offset += chunk) source.push(bytes.subarray(offset, offset + chunk));
  source.finish(); return source;
}

const structure = (overrides: Partial<ResponseCandidateStructure> = {}): ResponseCandidateStructure => ({
  id: "answer", role: "assistant", channel: "final", recipient: "all", status: "finished_successfully", endTurn: true,
  contentType: "text", hidden: false, parent: "user", ...overrides,
});
const inputStructure = structure({ id: "user", role: "user", channel: null, parent: undefined, endTurn: null });

test("a failed stream keeps ChatGPT's error slugs and an unknown patch path, never its text", () => {
  const binding = { userMessageId: "user" };
  const failed = project(binding, [
    { event: "message", value: { type: "error", error_code: "rate_limit_exceeded", error: { type: "limit", message: "private words" }, status: 429 } },
  ]).facts();
  expect(failed.reason).toBe("response_upstream_error");
  expect(failed.upstreamError).toEqual({ code: "rate_limit_exceeded", type: "error", errorType: "limit", status: 429 });
  expect(JSON.stringify(failed)).not.toContain("private words");
  const named = project(binding, [{ event: "error", value: { error: { code: "server overloaded, retry" } } }]).facts();
  expect(named.upstreamError).toEqual({ code: undefined, type: undefined, errorType: undefined, status: undefined });
  const patched = project(binding, [
    { event: "message", value: { type: "input_message", input_message: { id: "user", author: { role: "user" }, content: { content_type: "text", parts: ["hi"] } } } },
    { event: "message", value: { p: "", o: "add", v: { message: { id: "a", author: { role: "assistant" }, content: { content_type: "text", parts: [""] }, channel: "final", recipient: "all" } } } },
    { event: "message", value: { p: "/message/new_field", o: "replace", v: 1 } },
  ]).facts();
  expect(patched.unsupportedPatch).toEqual({ operation: "replace", detail: "/message/new_field" });
});

test("server model census counts replies by slug and never echoes anything else", () => {
  const models = responseServerModels([
    { role: "user", serverModel: "gpt-6-thinking" },
    { role: "assistant", serverModel: "gpt-6-thinking", serverEffort: "extended" },
    { role: "assistant", serverModel: "gpt-6-thinking", serverEffort: "extended" },
    { role: "assistant", serverModel: "gpt-6" },
    { role: "assistant", serverModel: "private text with spaces", serverEffort: "extended" },
    { role: "assistant" },
  ]);
  expect(models).toEqual([
    { model: "gpt-6-thinking", effort: "extended", count: 2 },
    { model: "gpt-6", effort: "missing", count: 1 },
    { model: "other", effort: "extended", count: 1 },
  ]);
  expect(safeDetail({ serverModels: models })).toEqual({ serverModels: models });
});

test.each([
  ["parent", parentMissingFinal, 25, 10, 5, 3],
  ["child", childMissingFinal, 30, 12, 6, 4],
] as const)("%s incident: structure census and chunked projection keep the missing-final negative", (_label, fixture, events, messages, assistants, hiddenCommentary) => {
  expect(fixture.events).toHaveLength(events);
  // Direct snapshot census, independent of the runtime merger, visibility filter and diagnostics.
  const snapshots = fixture.events.flatMap(event => {
    const frame = event.value as any;
    return frame?.v?.message ? [frame.v.message] : frame?.input_message ? [frame.input_message] : [];
  });
  expect(snapshots).toHaveLength(messages);
  expect(snapshots.filter(message => message.author.role === "assistant")).toHaveLength(assistants);
  expect(snapshots.filter(message => message.channel === "final")).toHaveLength(0);
  expect(snapshots.filter(message => message.channel === "commentary" && message.metadata.is_visually_hidden_from_conversation === true))
    .toHaveLength(hiddenCommentary);
  expect(snapshots.filter(message => message.content.content_type === "thoughts")).toHaveLength(2);
  for (const chunk of [1, 17, 65536]) {
    const source = project(fixture.binding, fixture.events, chunk);
    expect(source.result()).toEqual({ state: "awaiting_final", ...fixture.binding });
    const audit = source.facts().candidateAudit;
    expect(source.facts()).toMatchObject({ done: true, streamComplete: true, inputBound: true, publicStates: [] });
    expect(audit).toMatchObject({ messageCount: messages, assistantCount: assistants, publicTextCount: 0,
      structuralFinalCount: 0, omittedCandidates: 0, rejectionCounts: { channel_not_final: messages,
        hidden: hiddenCommentary * 2 + 1, content_not_text: 2, recipient_not_all: hiddenCommentary,
        input_unbound: 0, end_turn_not_true: messages } });
    expect(audit.candidates.map(candidate => candidate.inputBinding.status))
      .toEqual(["current_input", ...Array(messages - 1).fill("descendant")]);
    // New facts remain useful after the normal telemetry sanitizer, without changing its policy.
    expect(safeDetail({ projection: { candidateAudit: audit } })).toEqual({ projection: { candidateAudit: audit } });
    expect(JSON.stringify(audit)).not.toContain("node-");
    expect(JSON.stringify(audit)).not.toContain("conversation-fixture");
    const artifact = source.takeEvidence()!;
    expect(artifact.summary).toMatchObject({ events, withheld: 0, dropped: 0, replayable: true });
    expect(replayChatGptResponseEvidence(artifact, chunk)).toMatchObject({ state: "replayed",
      result: source.result(), facts: { candidateAudit: audit } });
  }
});

test.each([parentMissingFinal, childMissingFinal])("an explicit final descendant after the incident structure remains deliverable", fixture => {
  const last = [...fixture.events].reverse().find(event => (event.value as any)?.v?.message);
  const parent = (last!.value as any).v.message.id;
  const answer = { id: "synthetic-final", author: { role: "assistant" }, channel: "final", recipient: "all",
    status: "finished_successfully", end_turn: true, content: { content_type: "text", parts: ["Public final"] },
    metadata: { parent_id: parent, is_complete: true, finish_details: { type: "stop" } } };
  const events = [...fixture.events.slice(0, -2), { event: "delta", value: { p: "", o: "add", c: 100,
    v: { message: answer, conversation_id: fixture.binding.conversationId } } }, ...fixture.events.slice(-2)];
  const source = project(fixture.binding, events);
  expect(source.result()).toMatchObject({ state: "complete", text: "Public final" });
  expect(source.facts().candidateAudit).toMatchObject({ publicTextCount: 1, structuralFinalCount: 1 });
  expect(source.facts().candidateAudit.candidates.at(-1)?.rejected).toEqual({});
});

test("candidate diagnostics explain incomplete, hidden, unbound and nonpublic structures without reading bodies", () => {
  const source = { ...structure({ id: "PRIVATE_ID", parent: "PRIVATE_PARENT", role: "PRIVATE_ROLE", channel: "PRIVATE_CHANNEL",
    recipient: "PRIVATE_TOOL", contentType: "PRIVATE_CONTENT_KIND", status: "PRIVATE_STATUS", finishType: "PRIVATE_FINISH",
    endTurn: "PRIVATE_END", complete: false, hidden: true }),
    get parts() { throw Error("diagnostics must not read bodies"); }, get fallback() { throw Error("no fallback body access"); } };
  const audit = responseCandidateDiagnostics([inputStructure, source], "user");
  expect(audit.candidates[1]).toMatchObject({ role: "other", channel: "other", recipient: { type: "other" },
    contentType: { type: "other" }, status: "other", endTurn: { status: "other" }, hidden: true,
    completion: { status: "incomplete" }, finish: { type: "other" }, inputBinding: { status: "unbound" } });
  expect(Object.keys(audit.candidates[1]!.rejected)).toHaveLength(10);
  expect(JSON.stringify(audit)).not.toContain("PRIVATE");
  expect(safeDetail(audit)).toEqual(audit);
});

test("binding diagnostics refuse a foreign user, a missing parent, a cycle and a non-user with the current ID", () => {
  for (const [extra, answer, relation] of [
    [[structure({ id: "other-user", role: "user", parent: "user" })], structure({ parent: "other-user" }), "other_input"],
    [[], structure({ parent: "missing" }), "unbound"],
    [[structure({ id: "loop", parent: "answer" })], structure({ parent: "loop" }), "cycle"],
    [[structure({ id: "user", role: "assistant", parent: undefined })], structure(), "unbound"],
  ] as const) {
    const audit = responseCandidateDiagnostics([inputStructure, ...extra, answer], "user");
    expect(audit.candidates.at(-1)?.inputBinding.status).toBe(relation);
    expect(audit.candidates.at(-1)?.rejected.input_unbound).toBeTrue();
  }
});

test("aggregate reasons include omitted candidates and optional completion metadata stays optional", () => {
  const messages = [inputStructure, ...Array.from({ length: 40 }, (_, i) => structure({ id: `answer-${i}` }))];
  const audit = responseCandidateDiagnostics(messages, "user");
  expect(audit).toMatchObject({ messageCount: 41, assistantCount: 40, structuralFinalCount: 40,
    rejectionCounts: { role_not_assistant: 1, input_unbound: 0, completion_incomplete: 0, finish_not_stop: 0 }, omittedCandidates: 9 });
  expect(audit.candidates).toHaveLength(32);
  expect(audit.candidates[1]).toMatchObject({ completion: { status: "missing" }, finish: { type: "missing" }, rejected: {} });
});

test("structural candidates never override ambiguous finals or unsupported public content", () => {
  const input = { id: "user", author: { role: "user" }, content: { content_type: "text" } };
  const answer = { id: "answer", author: { role: "assistant" }, channel: "final", recipient: "all", status: "finished_successfully",
    end_turn: true, content: { content_type: "text", parts: ["public"] }, metadata: { parent_id: "user" } };
  const frames = (answers: unknown[]) => ["v1", { type: "input_message", input_message: input, conversation_id: "conversation" },
    ...answers.map(message => ({ message, conversation_id: "conversation" })), { type: "message_stream_complete" }, "[DONE]"]
    .map(value => ({ event: "message", value }));
  const ambiguous = project({ userMessageId: "user" }, frames([answer, { ...answer, id: "second" }]));
  expect(ambiguous.facts().candidateAudit.structuralFinalCount).toBe(2);
  expect(ambiguous.result()).toMatchObject({ state: "rejected", reason: "response_final_message_ambiguous" });
  const unsupported = project({ userMessageId: "user" }, frames([{ ...answer, content: { content_type: "text" } }]));
  expect(unsupported.facts().candidateAudit.structuralFinalCount).toBe(1);
  expect(unsupported.result()).toMatchObject({ state: "rejected", reason: "response_content_unsupported" });
});

test("unsupported-event diagnostics inspect only fixed own-key presence without reading values", () => {
  const value = Object.create({ p: "PRIVATE_INHERITED_PATH" });
  for (const key of ["type", "message", "end_turn", "content", "metadata", "PRIVATE_UNKNOWN_KEY"]) {
    Object.defineProperty(value, key, { enumerable: true, get() { throw Error("must not read PRIVATE_VALUE"); } });
  }
  const audit = responseUnsupportedEventDiagnostics(158, "private_sse_name", "unrecognized", value);
  expect(audit).toMatchObject({ frameIndex: 158, sse: { type: "other" }, stage: "unrecognized",
    keys: { hasType: true, hasMessage: true, hasEndTurn: true, hasContent: true, hasMetadata: true, hasPath: false } });
  expect(Object.values(audit.keys).every(value => typeof value === "boolean")).toBeTrue();
  expect(JSON.stringify(audit)).not.toMatch(/PRIVATE|private_sse_name/);
  expect(safeDetail({ firstUnsupportedEvent: audit })).toEqual({ firstUnsupportedEvent: audit });
});

test("every notification rejection key has a safe presence flag, including opaque routing fields", () => {
  const empty = responseUnsupportedEventDiagnostics(1, "message", "notification", {});
  for (const key of responseSemanticKeys) {
    const value = Object.defineProperty({}, key, { get() { throw Error("must not read a rejected field"); } });
    const audit = responseUnsupportedEventDiagnostics(1, "message", "notification", value);
    expect(Object.values(audit.keys).filter(Boolean)).toHaveLength(1);
    expect(audit.keys).not.toEqual(empty.keys);
    expect(safeDetail({ firstUnsupportedEvent: audit })).toEqual({ firstUnsupportedEvent: audit });
  }
});

test("an unsupported event after a proved final defers to the DOM and records its stage without payloads", () => {
  const binding = { userMessageId: "user", conversationId: "conversation" };
  const prefix: Event[] = [
    { event: "message", value: "v1" },
    { event: "message", value: { type: "input_message", conversation_id: "conversation",
      input_message: { id: "user", author: { role: "user" }, content: { content_type: "text", parts: [] } } } },
    { event: "message", value: { message: { id: "answer", author: { role: "assistant" }, channel: "final", recipient: "all",
      content: { content_type: "text", parts: ["PRIVATE_ANSWER"] }, status: "finished_successfully", end_turn: true,
      metadata: { parent_id: "user", is_complete: true, finish_details: { type: "stop" } } } } },
  ];
  const scenarios = [
    { event: "message", value: { type: "perf_stats", end_turn: true }, stage: "notification" },
    { event: "ping", value: { type: "private_control_name" }, stage: "ping" },
    { event: "message", value: { type: "content_references_patch", message_id: "answer", op: "remove", content_references: [] }, stage: "metadata_patch" },
    { event: "message", value: { type: "stream_handoff", conversation_id: "conversation", status: "PRIVATE_STATUS" }, stage: "stream_handoff" },
    { event: "message", value: { type: "private_control_name", status: "PRIVATE_STATUS" }, stage: "unrecognized" },
    { event: "private_sse_name", value: {}, stage: "unrecognized" },
  ];
  for (const scenario of scenarios) for (const chunk of [1, 17, 65536]) {
    const source = project(binding, [...prefix,
      { event: scenario.event, value: { ...scenario.value, PRIVATE_UNKNOWN_KEY: { payload: "PRIVATE_PAYLOAD" } } },
      { event: "message", value: { type: "message_stream_complete" } }, { event: "message", value: "[DONE]" },
    ], chunk);
    expect(source.result()).toEqual({ state: "rejected", reason: "response_event_unsupported", kind: "unsupported" });
    const audit = source.facts().firstUnsupportedEvent!;
    expect(audit).toMatchObject({ frameIndex: 4, stage: scenario.stage,
      sse: { type: scenario.event === "private_sse_name" ? "other" : scenario.event } });
    expect(source.facts()).toMatchObject({ frames: 5, observedDone: true, observedStreamComplete: true,
      candidateAudit: { structuralFinalCount: 1 } });
    expect(JSON.stringify(audit)).not.toMatch(/PRIVATE|private_control_name|private_sse_name/);
    expect(safeDetail({ projection: { firstUnsupportedEvent: audit } })).toEqual({ projection: { firstUnsupportedEvent: audit } });
    source.takeEvidence();
    expect(source.facts().firstUnsupportedEvent).toEqual(audit);
  }
});

test("an unsupported event before any proved final still rejects the source", () => {
  const binding = { userMessageId: "user", conversationId: "conversation" };
  const source = project(binding, [{ event: "message", value: "v1" },
    { event: "message", value: { type: "input_message", conversation_id: "conversation",
      input_message: { id: "user", author: { role: "user" }, content: { content_type: "text", parts: [] } } } },
    { event: "message", value: { type: "private_control_name", status: "PRIVATE_STATUS" } },
    { event: "message", value: { message: { id: "answer", author: { role: "assistant" }, channel: "final", recipient: "all",
      content: { content_type: "text", parts: ["PRIVATE_ANSWER"] }, status: "finished_successfully", end_turn: true,
      metadata: { parent_id: "user", is_complete: true, finish_details: { type: "stop" } } } } },
    { event: "message", value: { type: "message_stream_complete" } }, { event: "message", value: "[DONE]" }], 65536);
  expect(source.result()).toEqual({ state: "rejected", reason: "response_event_unsupported", kind: "unsupported" });
});

test("page tool calls are counted by allowlisted family and never echo a recipient", () => {
  const calls = responsePageToolCalls(["functions.exec", "functions_exec", "python", "python_user_visible", "container.exec",
    "web.run", "browser.open", "file_search.msearch", "canmore.create_textdoc", "image_gen.text2im", "api_tool.call_tool",
    "PRIVATE_TOOL.call", "all"].map(recipient => ({ role: "assistant", recipient })));
  expect(calls).toEqual({ total: 12, families: { functions: 2, python: 2, container: 1, web: 2, file_search: 1, canvas: 1,
    image_gen: 1, api_tool: 1, other: 1 } });
  expect(responsePageToolCalls([{ role: "tool", recipient: "python" }, { role: "assistant", recipient: undefined }]).total).toBe(0);
  expect(JSON.stringify(calls)).not.toContain("PRIVATE");
  expect(safeDetail({ pageToolCalls: calls })).toEqual({ pageToolCalls: calls });
});

test("first unsupported-event location survives later frames, transport resets and stronger failures", () => {
  const source = new ChatGptResponseSource({ userMessageId: "user", conversationId: "conversation" });
  const push = (value: unknown) => source.push(Buffer.from(`data: ${JSON.stringify(value)}\n\n`));
  push("v1");
  push({ type: "input_message", conversation_id: "conversation",
    input_message: { id: "user", author: { role: "user" }, content: { content_type: "text", parts: [] } } });
  source.beginTransport();
  push("v1");
  push({ type: "private_control_name", status: "PRIVATE_STATUS" });
  const first = source.facts().firstUnsupportedEvent!;
  expect(first).toMatchObject({ frameIndex: 4, stage: "unrecognized", keys: { hasStatus: true } });
  first.keys.hasStatus = false;
  expect(source.facts().firstUnsupportedEvent!.keys.hasStatus).toBeTrue();
  source.beginTransport();
  push({ type: "perf_stats", end_turn: true });
  push({ conversation_id: "foreign" });
  expect(source.result()).toMatchObject({ state: "rejected", reason: "response_identity_mismatch" });
  expect(source.facts().firstUnsupportedEvent).toMatchObject({ frameIndex: 4, stage: "unrecognized", keys: { hasStatus: true } });
});

test("accepted notices and unrelated parser errors do not invent unsupported-event diagnostics", () => {
  for (const [value, reason] of [
    [{ type: "perf_stats" }, undefined],
    [{ type: "private_presentation_name", payload: "PRIVATE_PAYLOAD" }, "response_event_unrecognized"],
    [{ p: 123, v: "PRIVATE_VALUE" }, "response_patch_unsupported"],
    [{ error: "PRIVATE_ERROR" }, "response_upstream_error"],
  ] as const) {
    const source = project({ userMessageId: "user" }, [{ event: "message", value: "v1" }, { event: "message", value }]);
    expect(source.facts().firstUnsupportedEvent).toBeUndefined();
    if (reason) expect(source.result()).toMatchObject({ state: "rejected", reason });
  }
});
