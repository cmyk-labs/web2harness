import { expect, test } from "bun:test";
import { ChatGptResponseSource, responseSourceBlocksFallback } from "../../../../src/adapters/chatgpt-web/browser/response-source";

const binding = { userMessageId: "current-user", conversationId: "current-conversation" };
const user = { id: binding.userMessageId, author: { role: "user" }, content: { content_type: "text", parts: ["input"] } };
function candidate(text = "partial", overrides: Record<string, unknown> = {}) {
  return { id: "current-answer", author: { role: "assistant" }, channel: "final", recipient: "all",
    content: { content_type: "text", parts: [text] }, status: "finished_successfully", end_turn: false,
    metadata: { parent_id: user.id, is_complete: false, finish_details: { type: "max_tokens" } }, ...overrides };
}
function project(messages: unknown[], tail: unknown[] = [], done = true) {
  const source = new ChatGptResponseSource(binding);
  const frames = ["v1", { type: "input_message", conversation_id: binding.conversationId, input_message: user },
    ...messages.map(message => ({ message, conversation_id: binding.conversationId })), ...tail,
    { type: "message_stream_complete", conversation_id: binding.conversationId }, ...done ? ["[DONE]"] : []];
  for (const frame of frames) source.push(Buffer.from(`data: ${frame === "[DONE]" ? frame : JSON.stringify(frame)}\n\n`));
  source.finish(); return source.result();
}

test("explicit truncation preserves exact public text, including an empty answer, without claiming completion", () => {
  for (const text of ["", " \n", "精确\n\n重复。重复。\n```ts\nunfinished"]) {
    const result = project([candidate(text)]);
    expect(result).toEqual({ state: "incomplete", reason: "max_output_tokens", text,
      messageId: "current-answer", conversationId: binding.conversationId, userMessageId: user.id });
    expect(responseSourceBlocksFallback(result)).toBeTrue();
  }
  expect(project([candidate("public commentary", { channel: "commentary" })])).toMatchObject({ state: "incomplete", text: "" });
  expect(project([candidate("PRIVATE", { channel: "analysis" })])).toMatchObject({ state: "awaiting_final" });
  expect(project([candidate("PRIVATE", { recipient: "tool" })])).toMatchObject({ state: "awaiting_final" });
});

test("partial delivery still requires a unique current-user branch and terminal transport", () => {
  const metadata = { is_complete: false, finish_details: { type: "length" } };
  expect(project([candidate("foreign", { metadata: { ...metadata, parent_id: "other-user" } })]))
    .toMatchObject({ state: "rejected", reason: "response_parent_unbound" });
  expect(project([{ ...user, id: "other-user", metadata: { parent_id: user.id } },
    candidate("foreign", { metadata: { ...metadata, parent_id: "other-user" } })]))
    .toMatchObject({ state: "rejected", reason: "response_parent_unbound" });
  expect(project([candidate(), candidate("other", { id: "second-answer" })])).toMatchObject({ state: "rejected" });
  expect(project([candidate()], [], false)).toMatchObject({ state: "collecting" });
  expect(project([candidate()], [{ error: { message: "PRIVATE" } }])).toMatchObject({ state: "rejected", reason: "response_upstream_error" });
  expect(project([candidate()], [{ type: "future", status: "PRIVATE" }])).toMatchObject({ state: "rejected" });
  expect(project([candidate()], [{ type: "future_presentation" }])).toMatchObject({ state: "rejected" });
});

test("truncated unresolved semantic content is never substituted with an unsafe plain-text guess", () => {
  const result = project([candidate("candidate", { metadata: { parent_id: user.id, finish_details: { type: "max_tokens" },
    content_references: [{ type: "unknown_widget", payload: "PRIVATE" }] } })]);
  expect(result).toMatchObject({ state: "rejected", reason: "response_references_unsupported" });
  expect(JSON.stringify(result)).not.toContain("PRIVATE");
});
