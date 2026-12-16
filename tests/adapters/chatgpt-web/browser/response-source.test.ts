import { expect, test } from "bun:test";
import { ServerSentEventDecoder } from "../../../../src/adapters/chatgpt-web/browser/sse-decoder";
import { ChatGptResponseSource, responseSourceBlocksFallback } from "../../../../src/adapters/chatgpt-web/browser/response-source";
import { chatGptResponseRequestBinding } from "../../../../src/adapters/chatgpt-web/browser/response-stream";
import { parseNativeToolCallReply } from "../../../../src/adapters/chatgpt-web/tools/native-tool-call-block";

const binding = { userMessageId: "user-current", conversationId: "conversation-current" };
const user = { id: binding.userMessageId, author: { role: "user" }, channel: null, recipient: "all",
  content: { content_type: "text", parts: ["input"] }, status: "finished_successfully", end_turn: null, metadata: {} };
const message = (overrides = {}) => ({ id: "answer-current", author: { role: "assistant" }, channel: "final", recipient: "all",
  content: { content_type: "text", parts: [""] }, status: "in_progress", end_turn: null,
  metadata: { parent_id: user.id, citations: [], content_references: [] }, ...overrides });
const terminal = { p: "", o: "patch", v: [
  { p: "/message/status", o: "replace", v: "finished_successfully" },
  { p: "/message/end_turn", o: "replace", v: true },
  { p: "/message/metadata", o: "append", v: { is_complete: true, finish_details: { type: "stop" } } },
] };
const begin = () => ["v1", { type: "input_message", input_message: user, conversation_id: binding.conversationId },
  { p: "", o: "add", v: { message: message(), conversation_id: binding.conversationId, error: null } }];
const end = () => [terminal, { type: "message_stream_complete", conversation_id: binding.conversationId }, "[DONE]"];
const wire = (frames: unknown[], eol = "\n", space = " ") => Buffer.from(frames.map(f => `data:${space}${f === "[DONE]" ? f : JSON.stringify(f)}${eol}${eol}`).join(""));
function project(frames: unknown[], chunk = 17) {
  const source = new ChatGptResponseSource(binding), bytes = wire(frames);
  for (let i = 0; i < bytes.length; i += chunk) source.push(bytes.subarray(i, i + chunk));
  source.finish(); return source;
}

test("SSE framing supports BOM, CR/LF/CRLF, no space and multiline data across byte boundaries", () => {
  for (const newline of ["\r", "\n", "\r\n"]) for (const chunk of [1, 2, 7, 1024]) {
    const received: unknown[] = [], decoder = new ServerSentEventDecoder((data, event) => received.push({ data, event }));
    const bytes = Buffer.from(`\uFEFF:comment${newline}event:sample${newline}data:中文${newline}data: 第二行${newline}${newline}data:incomplete`);
    for (let i = 0; i < bytes.length; i += chunk) decoder.push(bytes.subarray(i, i + chunk));
    decoder.finish(); expect(received).toEqual([{ data: "中文\n第二行", event: "sample" }]);
  }
  expect(() => new ServerSentEventDecoder(() => {}).push(new Uint8Array([0xff]))).toThrow();
  expect(() => new ServerSentEventDecoder(() => {}, 4).push(Buffer.from("12345"))).toThrow("response_stream_size_limit");
});

test("v1 inherited paths and terminal patches preserve table growth, literal code and repeated paragraphs", () => {
  const first = "| 名称 | 值 |\n| --- | --- |\n| Al", last = "pha | beta_code |\n\n重复\n\n重复\n\n```ps1\nWrite-Output '中文'\n```";
  for (const size of [1, 2, 13, 4096]) {
    const result = project([...begin(), { p: "/message/content/parts/0", o: "append", v: first }, { v: last }, ...end()], size).result();
    expect(result).toEqual({ state: "complete", text: first + last, messageId: "answer-current", conversationId: binding.conversationId });
  }
});

test("replace modifies the candidate before commit; repeated strings are never deduplicated", () => {
  const result = project([...begin(), { p: "/message/content/parts/0", o: "append", v: "old" },
    { o: "replace", v: "new" }, { o: "append", v: "new" }, ...end()]).result();
  expect(result).toMatchObject({ state: "complete", text: "newnew" });
});

test("presentation list truncation preserves both completion and independent reference validation", () => {
  for (const [field, size, type] of [["tool_icons", 0, "sources_footnote"], ["safe_urls", 1, "url"]] as const) {
    const trim = { p: "/message/metadata/" + field, o: "truncate", v: size };
    const prefix = [...begin(), { p: "", o: "patch", v: [
      { p: "/message/content/parts/0", o: "append", v: "before" }, trim,
      { p: "/message/content/parts/0", o: "append", v: " after" },
    ] }];
    expect(project(prefix).lifecycle().state).toBe("generating");
    expect(project([...prefix, ...end()]).result()).toMatchObject({ state: "complete", text: "before after" });
    const references = { p: "/message/metadata/content_references", o: "append", v: [{ type }] };
    // The stream can inherit the previous batch operation without an explicit 'o'.
    const fallback = project([...prefix, { v: [references, trim] }, ...end()]);
    expect(fallback.lifecycle()).toMatchObject({ state: "complete", messageId: "answer-current" });
    expect(fallback.result()).toEqual({ state: "rejected", kind: "unsupported", reason: "response_references_unsupported" });
    expect(responseSourceBlocksFallback(fallback.result())).toBeFalse();
    expect(project([...begin(), trim, ...end()]).lifecycle().state).toBe("complete");
    expect(project([...prefix, { error: "server error" }, ...end()]).result())
      .toMatchObject({ state: "rejected", reason: "response_upstream_error" });
  }
});

test("malformed and semantic truncations cannot authorize completion", () => {
  for (const [p, v] of [
    ["/message/metadata/tool_icons", -1], ["/message/metadata/safe_urls", "0"],
    ["/message/metadata/safe_urls", 1.5], ["/message/metadata/content_references", 0],
    ["/message/metadata/safe_urls/0", 0], ["/message/content/parts/0", 1], ["/message/status", 0],
  ]) {
    const src = project([...begin(), { p: "", o: "patch", v: [{ p, o: "truncate", v }] }, ...end()]);
    expect(src.result()).toMatchObject({ state: "rejected", reason: "response_patch_unsupported" });
    expect(src.lifecycle().state).not.toBe("complete");
  }
});

test("observed URL moderation metadata neither completes nor rewrites the bound answer", () => {
  // This control envelope was observed in authenticated DEV on 2026-10-19.
  // Its opaque link-check payload is not answer text or a completion receipt.
  const control = { type: "url_moderation", conversation_id: binding.conversationId,
    message_id: "answer-current", url_moderation_result: { synthetic: "not answer content" } };
  const prefix = [...begin(), { p: "/message/content/parts/0", o: "append", v: "[draft](https://example.test/old)" }, control];
  for (const chunk of [1, 17, 4096]) {
    const pending = project(prefix, chunk);
    expect(pending.result()).toEqual({ state: "collecting" });
    expect(pending.lifecycle().state).toBe("generating");
    const complete = project([...prefix, { o: "replace", v: "[final](https://example.test/new)" }, ...end()], chunk);
    expect(complete.result()).toMatchObject({ state: "complete", text: "[final](https://example.test/new)" });
  }
  expect(project([...begin(), { ...control, conversation_id: "foreign" }, ...end()]).result())
    .toMatchObject({ state: "rejected", reason: "response_identity_mismatch" });
  expect(project([...begin(), { ...control, error: { message: "failed" } }, ...end()]).result())
    .toMatchObject({ state: "rejected", reason: "response_upstream_error" });
});

test("input acknowledgement hydrates the initial user snapshot without permitting known identity changes", () => {
  const prefix = ["v1", { p: "", o: "add", v: { message: user, conversation_id: binding.conversationId } },
    { type: "input_message", input_message: { ...user, metadata: { parent_id: "system" } }, conversation_id: binding.conversationId }];
  const answer = { p: "", o: "add", v: { message: message({ content: { content_type: "text", parts: ["answer"] } }), conversation_id: binding.conversationId } };
  expect(project([...prefix, answer, ...end()]).result()).toMatchObject({ state: "complete", text: "answer" });
  expect(project([...prefix, { type: "input_message", input_message: { ...user, metadata: { parent_id: "different-system" } } }]).result())
    .toMatchObject({ state: "rejected", reason: "response_identity_mismatch" });
});

const handoff = { type: "stream_handoff", conversation_id: binding.conversationId, turn_exchange_id: "exchange-current",
  options: [{ type: "resume_sse_endpoint", topic_id: "turn-topic" }, { type: "subscribe_ws_topic", topic_id: "turn-topic" }] };
test("observed Pro handoff delegates only to independent answer validation, never completes from SSE", () => {
  // Authenticated DEV 2026-10-22: the initial stream hands off to a site-owned WebSocket.
  // It can do so before even the input snapshot. DONE ends that HTTP stream, not generation.
  for (const prefix of [["v1"], begin()]) for (const chunk of [1, 17, 4096]) {
    for (const suffix of [[], ["[DONE]"], ...prefix.length > 1 ? [end()] : []]) {
      const source = project([...prefix, handoff, ...suffix], chunk);
      expect(source.result()).toEqual({ state: "rejected", reason: "response_stream_handoff", kind: "unsupported" });
      expect(responseSourceBlocksFallback(source.result())).toBeFalse();
      expect(["unknown", "generating"]).toContain(source.lifecycle().state);
    }
  }
  // Even a stale public candidate cannot be committed as the handed-off answer.
  const source = project([...begin(), { p: "/message/content/parts/0", o: "append", v: "draft" }, handoff, ...end()]);
  expect(source.result().state).toBe("rejected");
  for (const incomplete of [{ status: "finished_partial" }, { end_turn: true },
    { metadata: { parent_id: user.id, is_complete: false } },
    { metadata: { parent_id: user.id, finish_details: { type: "length" } } }]) {
    const rejected = project(["v1", { type: "input_message", input_message: user, conversation_id: binding.conversationId },
      { message: message(incomplete) }, handoff, "[DONE]"]).result();
    expect(rejected).toMatchObject({ state: "rejected", reason: JSON.stringify(incomplete).includes("\"length\"") ? "response_output_limit" : "response_message_incomplete" });
    expect(responseSourceBlocksFallback(rejected)).toBeTrue();
  }
});

test("handoff routing may change shape; only the conversation identifies the transfer", () => {
  // Routing hints belong to the site's own client. Their shape is not a reason to fail the turn.
  for (const value of [{ ...handoff, turn_exchange_id: "" }, { ...handoff, options: [] },
    { ...handoff, options: [handoff.options[0], handoff.options[0]] },
    { ...handoff, options: [handoff.options[0], { ...handoff.options[1], topic_id: "different" }] },
    { ...handoff, options: [{ type: "future_transport", topic_id: "turn-topic" }] },
    { ...handoff, options: [...handoff.options, { type: "future_transport" }] }, { ...handoff, routing_hint: { region: "x" } },
    { type: "stream_handoff", conversation_id: binding.conversationId }]) {
    const result = project([...begin(), value, ...end()]).result();
    expect(result).toEqual({ state: "rejected", reason: "response_stream_handoff", kind: "unsupported" });
    expect(responseSourceBlocksFallback(result)).toBeFalse();
  }
});

test("handoff does not mask unknown protocols, concealed mutations, identity conflicts or later errors", () => {
  for (const event of ["delta", "future_event"]) {
    const source = new ChatGptResponseSource(binding);
    source.push(Buffer.from(`event: ${event}\ndata: ${JSON.stringify(handoff)}\n\n`));
    expect(source.result()).toMatchObject({ state: "rejected", reason: "response_event_unsupported", kind: "unsupported" });
    expect(responseSourceBlocksFallback(source.result())).toBeFalse();
  }
  for (const value of [{ ...handoff, type: "future_handoff", end_turn: true }, { ...handoff, message: {} }, { ...handoff, c: 1 }, { ...handoff, status: "finished_successfully" },
    { ...handoff, metadata: { is_complete: true } }]) {
    const result = project([...begin(), value, ...end()]).result();
    expect(result).toMatchObject({ state: "rejected", reason: "response_event_unsupported", kind: "unsupported" });
    expect(responseSourceBlocksFallback(result)).toBeFalse();
  }
  for (const [extra, reason] of [
    [[{ ...handoff, conversation_id: "foreign" }], "response_identity_mismatch"],
    [[{ ...handoff, error: { message: "SECRET_ERROR" } }], "response_upstream_error"],
    [[handoff, { type: "error" }], "response_upstream_error"],
    [[handoff, { type: "future_protocol", end_turn: true }], "response_event_unsupported"],
    [[handoff, "[DONE]", { type: "message_stream_complete" }], "response_after_termination"],
  ] as const) {
    const result = project([...begin(), ...extra]).result();
    expect(result).toMatchObject({ state: "rejected", reason });
    expect(responseSourceBlocksFallback(result)).toBe(reason !== "response_event_unsupported");
  }
});

test("an out-of-band input acknowledgement does not redirect the current assistant delta", () => {
  const source = project(["v1", { p: "", o: "add", v: { message: message(), conversation_id: binding.conversationId } },
    { type: "input_message", input_message: user, conversation_id: binding.conversationId },
    { p: "/message/content/parts/0", o: "append", v: "answer" }, ...end()]);
  expect(source.result()).toMatchObject({ state: "complete", text: "answer" });
});

test("an exact user snapshot binds the observed request without a separate input acknowledgement", () => {
  // Authenticated DEV 2026-10-20: root user delta, hidden ancestry, final, and both
  // terminal markers were present; the redundant input_message envelope was absent.
  const root = { p: "", o: "add", c: 0, v: { message: user, conversation_id: binding.conversationId } };
  const hidden = message({ id: "system", author: { role: "system" }, channel: null,
    metadata: { parent_id: user.id, is_visually_hidden_from_conversation: true } });
  const answer = message({ content: { content_type: "text", parts: ["exact answer"] }, metadata: { parent_id: hidden.id } });
  const frames = ["v1", root, { c: 1, v: { message: hidden } }, { c: 2, v: { message: answer } }, ...end()];
  for (const size of [1, 17, 4096]) {
    expect(project(frames, size).result()).toMatchObject({ state: "complete", text: "exact answer" });
  }
  for (const wrongUser of [{ ...user, id: "foreign" }, { ...user, author: { role: "assistant" } }]) {
    expect(project(["v1", { ...root, v: { ...root.v, message: wrongUser } }, ...frames.slice(2)]).result())
      .toMatchObject({ state: "rejected", reason: "response_identity_incomplete" });
  }
  expect(project([...frames.slice(0, -1), {
    type: "input_message", input_message: { ...user, id: "foreign" },
  }, "[DONE]"]).result()).toMatchObject({ state: "rejected", reason: "response_identity_mismatch" });
});

test("private reasoning and tool bytes never reach an answer or telemetry", () => {
  const privateMessage = message({ id: "private", channel: "analysis", content: { content_type: "text", parts: ["PRIVATE_REASONING"] },
    status: "finished_successfully", end_turn: false });
  const source = project(["v1", { type: "input_message", input_message: user, conversation_id: binding.conversationId },
    { p: "", o: "add", v: { message: privateMessage, conversation_id: binding.conversationId } },
    { p: "/message/content/parts/0", o: "append", v: "MORE_PRIVATE_REASONING" },
    { p: "", o: "add", v: { message: message({ metadata: { parent_id: "private" } }), conversation_id: binding.conversationId } },
    { p: "/message/content/parts/0", o: "append", v: "public" }, ...end()]);
  expect(source.result()).toMatchObject({ state: "complete", text: "public" });
  expect(JSON.stringify(source.facts())).not.toContain("PRIVATE");
  expect(JSON.stringify(source)).not.toContain("PRIVATE");
});

test.each([[null], [undefined], ["opaque"]] as const)("non-public channel %s preserves ancestry without ending generation", channel => {
  // Shape observed in authenticated DEV: a completed, nonterminal assistant message after
  // a hidden system node, before any public final. Bodies/identities here are synthetic.
  const system = message({ id: "system", author: { role: "system" }, channel: null,
    status: "finished_successfully", metadata: { parent_id: user.id, is_visually_hidden_from_conversation: true } });
  const intermediate = message({ id: "intermediate", channel, recipient: undefined,
    status: "finished_successfully", end_turn: false, content: { content_type: "text", parts: ["PRIVATE_INTERMEDIATE"] },
    metadata: { parent_id: system.id, is_complete: true, finish_details: { type: "stop" } } });
  const prefix = ["v1", { type: "input_message", input_message: user, conversation_id: binding.conversationId },
    { p: "", o: "add", c: 0, v: { message: system, conversation_id: binding.conversationId } },
    { c: 1, v: { message: intermediate, conversation_id: binding.conversationId } }];
  for (const chunk of [1, 17, 4096]) {
    const pending = project(prefix, chunk);
    expect(pending.result()).toEqual({ state: "collecting" });
    expect(pending.lifecycle().state).toBe("generating");
    expect(JSON.stringify(pending)).not.toContain("PRIVATE_INTERMEDIATE");
    const final = { p: "", o: "add", c: 2, v: { conversation_id: binding.conversationId,
      message: message({ metadata: { parent_id: intermediate.id }, content: { content_type: "text", parts: ["Exact final"] } }) } };
    expect(project([...prefix, final, ...end()], chunk).result()).toMatchObject({ state: "complete", text: "Exact final" });
    expect(project([...prefix, ...end()], chunk).result()).toMatchObject({ state: "awaiting_final", ...binding });
    const foreign = { ...final, v: { ...final.v, message: message({ metadata: { parent_id: "unbound" } }) } };
    expect(project([...prefix, foreign, ...end()], chunk).result()).toMatchObject({ state: "rejected", reason: "response_parent_unbound" });
  }
});

test.each([
  ["DONE alone", ["[DONE]"], "response_identity_incomplete"],
  ["wrong input", [{ type: "input_message", input_message: { ...user, id: "old" }, conversation_id: binding.conversationId }], "response_identity_mismatch"],
  ["foreign conversation", [{ p: "", o: "add", v: { message: message(), conversation_id: "foreign" } }], "response_identity_mismatch"],
  ["unknown operation", [{ p: "/message/content/parts/0", o: "mystery", v: "text" }], "response_patch_unsupported"],
  ["server error", [{ error: { message: "private error" } }], "response_upstream_error"],
] as const)("%s cannot become a successful response", (_name, frames, reason) => {
  const source = project([...begin(), ...frames, { type: "message_stream_complete", conversation_id: binding.conversationId }, "[DONE]"]);
  expect(source.result()).toMatchObject({ state: "rejected", reason: _name === "DONE alone" ? "response_after_termination" : reason });
});

test("transport end and stream DONE do not replace the final message's terminal contract", () => {
  const content = { p: "/message/content/parts/0", o: "append", v: "answer" };
  expect(project([...begin(), content, "[DONE]"]).result()).toEqual({ state: "collecting" });
  expect(project([...begin(), content, { type: "message_stream_complete", conversation_id: binding.conversationId }, "[DONE]"]).result())
    .toMatchObject({ state: "awaiting_final", ...binding });
  const partial = { ...terminal, v: [...terminal.v, { p: "/message/status", o: "replace", v: "finished_partial" }] };
  expect(project([...begin(), content, partial, { type: "message_stream_complete", conversation_id: binding.conversationId }, "[DONE]"]).result())
    .toMatchObject({ state: "rejected", reason: "response_message_incomplete" });
});

test("unbound ancestry, multiple finals, unresolved references and late data are refused", () => {
  const content = { p: "/message/content/parts/0", o: "append", v: "answer" };
  for (const [patch, reason] of [
    [{ p: "/message/metadata/parent_id", o: "replace", v: "old-answer" }, "response_parent_unbound"],
    [{ p: "/message/metadata/content_references", o: "replace", v: [{ type: "citation" }] }, "response_references_unsupported"],
  ] as const) expect(project([...begin(), content, patch, ...end()]).result()).toMatchObject({ state: "rejected", reason });
  const two = project([...begin(), content, terminal, { p: "", o: "add", v: { message: message({ id: "second" }), conversation_id: binding.conversationId } }, content, ...end()]);
  expect(two.result()).toMatchObject({ state: "rejected", reason: "response_final_message_ambiguous" });
  expect(project([...begin(), content, ...end(), content]).result()).toMatchObject({ state: "rejected", reason: "response_after_termination" });
  const late = new ChatGptResponseSource(binding);
  late.push(Buffer.concat([wire([...begin(), content, ...end()]), Buffer.from('data: {"unfinished":')]));
  late.finish();
  expect(late.result()).toMatchObject({ state: "rejected", reason: "response_after_termination" });
});

test("optional terminal metadata does not override successful completion, identity or explicit failure", () => {
  const candidate = (metadata: Record<string, unknown> = {}, status = "finished_successfully") => [
    "v1", { type: "input_message", input_message: user, conversation_id: binding.conversationId },
    { message: message({ status, end_turn: true, content: { content_type: "text", parts: ["complete answer"] },
      metadata: { parent_id: user.id, ...metadata } }), conversation_id: binding.conversationId },
    { type: "message_stream_complete", conversation_id: binding.conversationId }, "[DONE]",
  ];
  for (const metadata of [{}, { is_complete: true }, { finish_details: { type: "stop" } }]) {
    const result = project(candidate(metadata)).result();
    expect(result).toMatchObject({ state: "complete", text: "complete answer" });
    expect(responseSourceBlocksFallback(result)).toBe(false);
  }
  for (const [metadata, status, reason] of [
    [{ is_complete: false }, "finished_successfully", "response_message_incomplete"],
    [{ finish_details: { type: "length" } }, "finished_successfully", "response_output_limit"],
    [{ is_complete: true, finish_details: { type: "max_tokens" } }, "other", "response_output_limit"],
    [{ finish_details: {} }, "finished_successfully", "response_message_incomplete"],
    [{ finish_details: null }, "finished_successfully", "response_message_incomplete"],
    [{}, "finished_partial", "response_message_incomplete"],
    [{ parent_id: "unbound-parent" }, "finished_successfully", "response_parent_unbound"],
  ] as const) {
    const result = project(candidate(metadata, status)).result();
    expect(result).toMatchObject(reason === "response_output_limit"
      ? { state: "incomplete", reason: "max_output_tokens", text: "complete answer", messageId: "answer-current" }
      : { state: "rejected", reason });
    expect(responseSourceBlocksFallback(result)).toBe(true);
  }
  const noDone = project(candidate().slice(0, -1)).result();
  expect(noDone).toEqual({ state: "collecting" });
});

test("the message marker does not freeze the response before DONE", () => {
  const frames = [...begin(), { p: "/message/content/parts/0", o: "append", v: "complete" }, terminal,
    { type: "message_stream_complete", conversation_id: binding.conversationId }];
  const source = new ChatGptResponseSource(binding);
  source.push(wire(frames));
  expect(source.result()).toEqual({ state: "collecting" });
  source.push(wire([{ p: "/message/content/parts/0", o: "append", v: " answer" }, "[DONE]"]));
  source.finish();
  expect(source.result()).toMatchObject({ state: "complete", text: "complete answer" });
  for (const [negative, reason] of [
    [{ p: "/message/metadata/is_complete", o: "replace", v: false }, "response_message_incomplete"],
    [{ p: "/message/metadata/finish_details", o: "replace", v: { type: "length" } }, "response_output_limit"],
    [{ p: "/message/metadata/finish_details", o: "replace", v: { type: "max_tokens" } }, "response_output_limit"],
    [{ p: "/message/status", o: "replace", v: "interrupted" }, "response_message_incomplete"],
  ] as const) {
    const result = project([...frames, negative, "[DONE]"]).result();
    expect(result).toMatchObject(reason === "response_output_limit"
      ? { state: "incomplete", reason: "max_output_tokens", text: "complete", messageId: "answer-current" }
      : { state: "rejected", reason });
    expect(responseSourceBlocksFallback(result)).toBeTrue();
  }
  const unknown = project([...frames, { p: "/unsupported-projection", o: "replace", v: {} }, "[DONE]"]).result();
  expect(unknown).toEqual({ state: "rejected", reason: "response_patch_unsupported", kind: "unsupported" });
  // This source cannot prove survival; only an independently bound DOM answer can.
  expect(responseSourceBlocksFallback(unknown)).toBeFalse();
  expect(project([...frames, "[DONE]", { p: "/message/content/parts/0", o: "append", v: "late" }]).result())
    .toEqual({ state: "rejected", reason: "response_after_termination" });
});

test("removing optional completion metadata restores absence, not explicit failure", () => {
  for (const keys of [["is_complete"], ["finish_details"], ["is_complete", "finish_details"]]) {
    const frames = [...begin(), { p: "/message/content/parts/0", o: "append", v: "complete answer" }, terminal,
      { p: "", o: "patch", v: keys.map(key => ({ p: `/message/metadata/${key}`, o: "remove" })) },
      { type: "message_stream_complete", conversation_id: binding.conversationId }, "[DONE]"];
    expect(project(frames).result()).toMatchObject({ state: "complete", text: "complete answer" });
    for (const [key, value] of [["is_complete", false], ["finish_details", { type: "length" }], ["finish_details", null]]) {
      const negative = [...frames.slice(0, -2), { p: `/message/metadata/${key}`, o: "add", v: value }, ...frames.slice(-2)];
      expect(project(negative).result()).toMatchObject(JSON.stringify(value).includes("\"length\"")
        ? { state: "incomplete", reason: "max_output_tokens", text: "complete answer" }
        : { state: "rejected", reason: "response_message_incomplete" });
    }
  }
});

test("top-level remove without v follows the same semantics as a nested removal", () => {
  for (const key of ["citations", "content_references", "is_complete", "finish_details", "model_dil_v2"]) {
    const prefix = [...begin(), { p: "/message/content/parts/0", o: "append", v: "complete answer" }, terminal];
    const remove = { p: `/message/metadata/${key}`, o: "remove" };
    const tail = [{ type: "message_stream_complete", conversation_id: binding.conversationId }, "[DONE]"];
    expect(project([...prefix, remove, ...tail]).result()).toEqual(
      project([...prefix, { p: "", o: "patch", v: [remove] }, ...tail]).result());
  }
  // A missing value is not generally valid and cannot turn arbitrary frames into no-ops.
  for (const frame of [{}, { p: "/message/metadata/citations" }, { o: "remove" },
    { p: "/message/metadata/citations", o: "replace" }, { p: "/message/metadata/citations", o: "remove", unknown: true }]) {
    expect(project([...begin(), frame, ...end()]).result()).toMatchObject({ state: "rejected" });
  }
  expect(project([...begin(), { p: "/unsupported", o: "remove" }, ...end()]).result()).toMatchObject({ state: "rejected" });
});

test("request binding compares all text parts and retains edge whitespace and attachment parts", () => {
  const request = (parts: unknown[]) => ({ method: "POST", url: "https://chatgpt.com/backend-api/f/conversation",
    postData: JSON.stringify({ action: "next", conversation_id: binding.conversationId,
      messages: [{ ...user, content: { parts } }] }) });
  const attachment = { content_type: "image_asset_pointer", asset_pointer: "fixture-image" };
  for (const parts of [["input"], [attachment, "input"], ["in", attachment, "put"]]) {
    expect(chatGptResponseRequestBinding(request(parts), "input", binding.conversationId)).toEqual(binding);
  }
  for (const parts of [["input", "extra"], ["extra", "input"], [" input"], ["input\n"], ["input\t"], []]) {
    expect(chatGptResponseRequestBinding(request(parts), "input", binding.conversationId)).toBeUndefined();
  }
  expect(chatGptResponseRequestBinding(request([" input "]), " input ", binding.conversationId)).toEqual(binding);
  expect(chatGptResponseRequestBinding(request(["input"]), " input ", binding.conversationId)).toBeUndefined();
  expect(chatGptResponseRequestBinding(request(["a\nb"]), "a\r\nb", binding.conversationId)).toEqual(binding);
});

test("request binding requires this prompt, exact generation POST, user identity and conversation", () => {
  const request = { method: "POST", url: "https://chatgpt.com/backend-api/f/conversation", postData: JSON.stringify({ action: "next", conversation_id: binding.conversationId, messages: [user] }) };
  expect(chatGptResponseRequestBinding(request, "input", binding.conversationId)).toEqual(binding);
  for (const changed of [{ method: "GET" }, { url: `${request.url}/prepare` }, { postData: "{}" }]) {
    expect(chatGptResponseRequestBinding({ ...request, ...changed }, "input")).toBeUndefined();
  }
  expect(chatGptResponseRequestBinding(request, "different")).toBeUndefined();
  expect(chatGptResponseRequestBinding(request, "input", "old")).toBeUndefined();
});

test("complete source text retains exact native tool fences for the existing schema validator", () => {
  const text = '```codex_tool_calls\n{"calls":[{"name":"read_fixture","arguments":{"path":"input.txt"}}]}\n```';
  const result = project([...begin(), { p: "/message/content/parts/0", o: "append", v: text }, ...end()]).result();
  expect(result.state).toBe("complete");
  if (result.state !== "complete") throw new Error("Expected source");
  const tools = [{ type: "function" as const, name: "read_fixture", description: "Read a test fixture", parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"], additionalProperties: false } }];
  const parsed = parseNativeToolCallReply(result.text, tools);
  expect(parsed.issues).toEqual([]); expect(parsed.calls).toHaveLength(1);
  expect(parseNativeToolCallReply(result.text, []).calls).toHaveLength(0);
});

// Message topology observed in the 2026-10-18 owned DEV failure exports 3/5. Bodies and IDs
// are synthetic; this is a regression of the protocol shape, not a raw/private wire fixture.
test("completed descendant final supersedes an unfinished nonterminal commentary ancestor", () => {
  const commentary = message({ id: "progress", channel: "commentary", content: { content_type: "text", parts: ["Working"] } });
  const recap = message({ id: "recap", channel: null, content: { content_type: "reasoning_recap" },
    status: "finished_successfully", end_turn: false, metadata: { parent_id: commentary.id } });
  const final = message({ metadata: { parent_id: recap.id }, content: { content_type: "text", parts: ["Exact final"] } });
  const values = ["v1", { type: "input_message", input_message: user, conversation_id: binding.conversationId },
    ...[commentary, recap, final].map(m => ({ message: m, conversation_id: binding.conversationId })), ...end()];
  expect(project(values).result()).toMatchObject({ state: "complete", text: "Exact final" });
  for (const change of [
    { status: "finished_partial" }, { status: "error" }, { end_turn: true },
    { metadata: { parent_id: user.id, is_complete: false } },
    { metadata: { parent_id: user.id, finish_details: { type: "length" } } },
  ]) {
    const bad = structuredClone(values); (bad[2] as any).message = { ...commentary, ...change };
    expect(project(bad).result()).toMatchObject({ state: "rejected", reason: JSON.stringify(change).includes("\"length\"") ? "response_output_limit" : "response_message_incomplete" });
  }
  const sibling = structuredClone(values); (sibling[4] as any).message.metadata.parent_id = user.id;
  expect(project(sibling).result()).toMatchObject({ state: "rejected", reason: "response_message_incomplete" });
  const later = structuredClone(values); later.splice(later.length - 2, 0, { message: { ...commentary, id: "later", metadata: { parent_id: final.id } } } as any);
  expect(project(later).result()).toMatchObject({ state: "rejected", reason: "response_message_incomplete" });
});

test("semantic failure does not erase observed termination or mask later identity/server failures", () => {
  const unknown = { type: "unknown-control", payload: "not-authorized", status: "failed" };
  const source = project([...begin(), unknown, ...end()]);
  expect(source.result()).toEqual({ state: "rejected", reason: "response_event_unsupported", kind: "unsupported" });
  expect(source.facts()).toMatchObject({ done: false, streamComplete: false, observedDone: true, observedStreamComplete: true });
  for (const [late, reason] of [
    [{ conversation_id: "foreign" }, "response_identity_mismatch"],
    [{ p: "", o: "add", v: { conversation_id: "foreign" } }, "response_identity_mismatch"],
    [{ p: "", o: "patch", v: [{ p: "/conversation_id", o: "replace", v: "foreign" }] }, "response_identity_mismatch"],
    [{ type: "input_message", input_message: { ...user, id: "foreign" } }, "response_identity_mismatch"],
    [{ p: "", o: "replace", v: { error_code: "failure" } }, "response_upstream_error"],
    [{ error: { message: "not telemetry" } }, "response_upstream_error"],
  ] as const) {
    const result = project([...begin(), unknown, late, ...end()]).result();
    expect(result).toEqual({ state: "rejected", reason }); expect(responseSourceBlocksFallback(result)).toBe(true);
  }
  expect(project([...begin(), unknown, ...end(), { v: "late" }]).result())
    .toEqual({ state: "rejected", reason: "response_after_termination" });
});

const answer = (text: string) => ({ p: "/message/content/parts/0", o: "append", v: text });
const toast = { type: "toast", level: "warning", message: "Presentation only", toast_id: null };
const presentation = [{ type: "perf_stats" }, toast,
  { type: "client_delight_effect", version: 1, id: "effect", effect_id: "confetti", asset_path: "/effects/confetti.json",
    conversation_id: binding.conversationId, assistant_message_id: "answer-current" },
  { type: "user_signal_metadata", conversation_id: binding.conversationId, message_id: "answer-current",
    entry: { name: "signal", version: 1, payload: {} } },
  { type: "instant_answer_debug", conversation_id: binding.conversationId, payload: {} }];
const named = (event: string, value: unknown) => Buffer.from(`event: ${event}\ndata: ${JSON.stringify(value)}\n\n`);
function projectBuffers(buffers: Buffer[]) {
  const source = new ChatGptResponseSource(binding);
  for (const bytes of buffers) source.push(bytes);
  source.finish(); return source;
}

test("official presentation notifications neither change, select nor block a complete answer", () => {
  // Build 67419903 dispatches these before the delta cursor; an inherited path survives them.
  for (const chunk of [1, 17, 4096]) {
    const source = project([...begin(), presentation[0], answer("A"), ...presentation.slice(1), { v: "B" }, ...end()], chunk);
    expect(source.result()).toEqual({ state: "complete", text: "AB", messageId: "answer-current", conversationId: binding.conversationId });
    expect(source.facts()).toMatchObject({ ignoredNotifications: {}, unrecognizedEvents: {}, notifications:
      { perf_stats: 1, toast: 1, client_delight_effect: 1, user_signal_metadata: 1, instant_answer_debug: 1 } });
  }
  // The official client ignores an invalid presentation payload; so does the projection.
  const invalid = project([...begin(), { ...toast, level: "info" }, answer("Answer"), ...end()]);
  expect(invalid.result()).toMatchObject({ state: "complete", text: "Answer" });
  expect(invalid.facts().ignoredNotifications).toEqual({ toast: 1 });
  const ping = projectBuffers([wire(begin()), named("ping", {}), wire([answer("Answer"), ...end()])]);
  expect(ping.result()).toMatchObject({ state: "complete", text: "Answer" });
});

test("a notification name or ping cannot conceal a delta, selection or terminal field", () => {
  for (const concealed of [{ ...toast, v: "hidden" }, { ...toast, end_turn: true }, { type: "perf_stats", p: "/message/status", o: "replace", v: "x" },
    { type: "perf_stats", status: "finished_successfully" }]) {
    const result = project([...begin(), answer("Answer"), concealed, ...end()]).result();
    expect(result).toMatchObject({ state: "rejected", reason: "response_event_unsupported", kind: "unsupported" });
    expect(responseSourceBlocksFallback(result)).toBeFalse();
  }
  for (const value of [{ type: "toast", level: "warning", message: "x" }, { v: "hidden" }]) {
    const result = projectBuffers([wire(begin()), named("ping", value), wire([answer("Answer"), ...end()])]).result();
    expect(result).toMatchObject({ state: "rejected", reason: "response_event_unsupported" });
  }
});

test("content reference patches reach the bound public message before content projection", () => {
  const code = { type: "client_defined_widget", category: "code_block", start_idx: 4, end_idx: 8, matched_text: "CODE",
    data: { widget_type: "code_block", content: "print(1)", language: "py" } };
  const patch = (overrides = {}) => ({ type: "content_references_patch", message_id: "answer-current", content_references: [code], ...overrides });
  expect(project([...begin(), answer("Run CODE now"), patch(), ...end()]).result())
    .toMatchObject({ state: "complete", text: "Run ```py\nprint(1)\n``` now" });
  // An unsupported reference defers to DOM validation; replace removes it again.
  const unsupported = patch({ content_references: [{ type: "url", url: "https://example.test" }] });
  const deferred = project([...begin(), answer("Run CODE now"), unsupported, ...end()]).result();
  expect(deferred).toMatchObject({ state: "rejected", reason: "response_references_unsupported", kind: "unsupported" });
  expect(project([...begin(), answer("Plain"), unsupported, patch({ op: "replace", content_references: [] }), ...end()]).result())
    .toMatchObject({ state: "complete", text: "Plain" });
  // Another or unknown message is not this answer.
  expect(project([...begin(), answer("Plain"), patch({ message_id: "other", content_references: [{ type: "url" }] }), ...end()]).result())
    .toMatchObject({ state: "complete", text: "Plain" });
  for (const malformed of [patch({ op: "remove" }), patch({ content_references: ["x"] }), patch({ message_id: "" }), patch({ v: "hidden" })]) {
    const result = project([...begin(), answer("Plain"), malformed, ...end()]).result();
    expect(result).toMatchObject({ state: "rejected", reason: "response_event_unsupported", kind: "unsupported" });
    expect(responseSourceBlocksFallback(result)).toBeFalse();
  }
});

test("writing-block patches and unknown presentation events defer the answer to DOM validation", () => {
  const writing = { type: "writing_blocks_metadata_patch", message_id: "answer-current", writing_blocks: { draft: { content: "x", index: 0 } } };
  for (const [event, reason] of [[writing, "response_writing_blocks_unsupported"],
    [{ type: "future_effect", payload: { private: "not projected" } }, "response_event_unrecognized"],
    [{ type: "Odd Type!", id: "x", message_id: "answer-current", conversation_id: binding.conversationId }, "response_event_unrecognized"]] as const) {
    const source = project([...begin(), answer("Answer"), event, ...end()]);
    expect(source.result()).toEqual({ state: "rejected", reason, kind: "unsupported" });
    expect(responseSourceBlocksFallback(source.result())).toBeFalse();
    expect(source.lifecycle().state).toBe("generating");
  }
  expect(project([...begin(), { type: "future_effect" }, { type: "Odd Type!" }, ...end()]).facts().unrecognizedEvents)
    .toEqual({ future_effect: 1, other: 1 });
  // A writing patch for another message does not affect this answer.
  expect(project([...begin(), answer("Answer"), { ...writing, message_id: "other" }, ...end()]).result())
    .toMatchObject({ state: "complete", text: "Answer" });
});

test("unsupported projection still observes later identity, server and terminal failures", () => {
  for (const bad of [
    { type: "error" },
    { conversation_id: "foreign" },
    { message: message({ status: "finished_partial" }) },
    { p: "/message/metadata/finish_details/type", o: "replace", v: "max_tokens" },
    { p: "/message/metadata/finish_details", o: "replace", v: { type: "length" } },
    { p: "/message/metadata/is_complete", o: "replace", v: false },
    { p: "/message/status", o: "replace", v: "interrupted" },
  ]) {
    const source = project([...begin(), { type: "new_protocol", status: "unknown" }, bad, ...end()]);
    expect(responseSourceBlocksFallback(source.result())).toBeTrue();
    expect(source.result().state).toBe("rejected");
  }
});

test("deferral to DOM never hides positive failure evidence", () => {
  const unknown = { type: "future_effect" };
  for (const [frames, reason] of [
    [[...begin(), unknown, { message: message({ status: "finished_partial" }) }, "[DONE]"], "response_message_incomplete"],
    [[...begin(), unknown, { type: "error" }], "response_upstream_error"],
    [[...begin(), { ...unknown, conversation_id: "foreign" }], "response_identity_mismatch"],
    ...["status", "end_turn", "is_complete", "finish_details", "op", "input_message"].map(key =>
      [[...begin(), { ...unknown, [key]: "x" }, ...end()], "response_event_unsupported"]),
  ] as Array<[unknown[], string]>) {
    const result = project(frames).result();
    expect(result).toMatchObject({ state: "rejected", reason });
    expect(responseSourceBlocksFallback(result)).toBe(reason !== "response_event_unsupported");
  }
  const source = new ChatGptResponseSource(binding);
  source.push(named("future_event", unknown));
  expect(source.result()).toMatchObject({ state: "rejected", reason: "response_event_unsupported" });
});
