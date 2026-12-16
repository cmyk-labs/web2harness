import { expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { ChatGptResponseSource } from "../../../../src/adapters/chatgpt-web/browser/response-source";
import { ChatGptResponseStream } from "../../../../src/adapters/chatgpt-web/browser/response-stream";
import { ServerSentEventDecoder } from "../../../../src/adapters/chatgpt-web/browser/sse-decoder";
import { buildResponseJSON } from "../../../../src/responses/json";
import { bridgeToResponsesSSE } from "../../../../src/responses/stream";
import type { AdapterEvent } from "../../../../src/types";

const binding = { userMessageId: "long-user", conversationId: "long-conversation" };
const user = { id: binding.userMessageId, author: { role: "user" }, content: { content_type: "text", parts: ["input"] } };
const frame = (value: unknown) => Buffer.from(`data: ${value === "[DONE]" ? value : JSON.stringify(value)}\n\n`);
const prefix = () => ["v1", { type: "input_message", conversation_id: binding.conversationId, input_message: user }];
const answer = (text: string) => ({ message: { id: "long-answer", author: { role: "assistant" }, recipient: "all", channel: "final",
  status: "finished_successfully", end_turn: true, content: { content_type: "text", parts: [text] },
  metadata: { parent_id: user.id, is_complete: true, finish_details: { type: "stop" } } }, conversation_id: binding.conversationId });
const ending = () => [{ type: "message_stream_complete", conversation_id: binding.conversationId }, "[DONE]"];

test("lifetime SSE volume does not reject bounded revisions and complete text beyond the former 5M ceiling", () => {
  const source = new ChatGptResponseSource(binding);
  for (const value of prefix()) source.push(frame(value));
  const text = "x".repeat(5_000_001);
  // Four repeated snapshots exceed the former cumulative 16 MiB without retaining four answers.
  for (let i = 0; i < 4; i++) source.push(frame(answer(text)));
  for (const value of ending()) source.push(frame(value));
  source.finish(); expect(source.result()).toMatchObject({ state: "complete", text });
});

test("a single large CDP buffered chunk preserves Unicode, whitespace and the terminal contract", async () => {
  const text = " \n" + "中".repeat(5_000_001) + "\n\n";
  const wire = Buffer.concat([...prefix(), answer(text), ...ending()].map(frame)).toString("base64");
  const session = Object.assign(new EventEmitter(), {
    send: async (method: string) => method === "Page.getFrameTree" ? { frameTree: { frame: { id: "owned" } } }
      : method === "Network.streamResourceContent" ? { bufferedData: wire } : {}, detach: async () => {},
  });
  const page: any = Object.assign(new EventEmitter(), { context: () => ({ newCDPSession: async () => session }) });
  const source = new ChatGptResponseStream();
  await source.attach(page); source.activate("input", binding.conversationId);
  session.emit("Network.requestWillBeSent", { frameId: "owned", requestId: "request", request: {
    method: "POST", url: "https://chatgpt.com/backend-api/f/conversation",
    postData: JSON.stringify({ action: "next", conversation_id: binding.conversationId, messages: [user] }) } });
  session.emit("Network.responseReceived", { requestId: "request", response: { status: 200, mimeType: "text/event-stream" } });
  await new Promise(resolve => setTimeout(resolve, 0));
  session.emit("Network.loadingFinished", { requestId: "request" });
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(source.result()).toMatchObject({ state: "complete", text });
  expect(source.snapshot()).toMatchObject({ matchedRequests: 1, bodyRecoveryAttempted: false });
  await source.detach();
});

test("SSE resource admission bounds one undecoded event in bytes, independently of total answer length", () => {
  const values: string[] = [];
  const decoder = new ServerSentEventDecoder(value => values.push(value), Infinity, 256);
  for (let i = 0; i < 10; i++) decoder.push(Buffer.from(`data: ${"中".repeat(70)}\n\n`));
  expect(values).toHaveLength(10);
  expect(() => decoder.push(Buffer.from(`data: ${"中".repeat(100)}\n\n`))).toThrow("response_event_size_limit");
});

test("JSON and streaming terminal events preserve the complete multi-byte answer above 5M characters", async () => {
  const text = "中".repeat(5_000_001);
  const events: AdapterEvent[] = [{ type: "text_delta", text, phase: "final_answer" }, { type: "done", stopReason: "stop", endTurn: true }];
  const json = buildResponseJSON(events, "fixture");
  expect((json.output as any)[0].content[0].text).toBe(text);
  expect(json.status).toBe("completed");
  let delta = "", terminal = 0;
  const decoder = new ServerSentEventDecoder(data => {
    if (data === "[DONE]") return;
    const event = JSON.parse(data);
    if (event.type === "response.output_text.delta") delta += event.delta;
    if (event.type === "response.completed") {
      terminal++; expect(event.response.output[0].content[0].text).toBe(text);
    }
  });
  const reader = bridgeToResponsesSSE((async function* () { yield* events; })(), "fixture").getReader();
  for (;;) { const next = await reader.read(); if (next.done) break; decoder.push(next.value); }
  decoder.finish(); expect(delta).toBe(text); expect(terminal).toBe(1);
});

test("a long page-tool loop is not rejected by its message count", () => {
  const source = new ChatGptResponseSource(binding);
  for (const value of prefix()) source.push(frame(value));
  let parent = user.id;
  for (let index = 0; index < 300; index++) {
    const id = `tool-${index}`;
    source.push(frame({ message: { id, author: { role: "assistant" }, recipient: "python", channel: "commentary", status: "finished_successfully",
      end_turn: false, content: { content_type: "text", parts: ["hidden"] }, metadata: { parent_id: parent, is_visually_hidden_from_conversation: true } },
    conversation_id: binding.conversationId }));
    parent = id;
  }
  source.push(frame({ ...answer("done"), message: { ...answer("done").message, metadata: { parent_id: parent, is_complete: true, finish_details: { type: "stop" } } } }));
  for (const value of ending()) source.push(frame(value));
  source.finish();
  expect(source.result()).toMatchObject({ state: "complete", text: "done" });
  expect(source.facts().candidateAudit.pageToolCalls.total).toBe(300);
});
