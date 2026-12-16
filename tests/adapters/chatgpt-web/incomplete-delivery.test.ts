import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_RUNTIME_PARAMETERS } from "../../../launcher/shared/runtime-parameters.cjs";
import { ChatGptIncompleteResponse } from "../../../src/adapters/chatgpt-web/adapter-error";
import { createChatGptWebAdapter } from "../../../src/adapters/chatgpt-web/adapter";
import { ChatGptBrowserWorker, type BrowserTurn } from "../../../src/adapters/chatgpt-web/browser/browser-worker";
import { recoverCompactionInstruction } from "../../../src/adapters/chatgpt-web/conversation/compaction-continuation";
import { extractChatGptTurnIdentity } from "../../../src/adapters/chatgpt-web/prompt/environment";
import { CHATGPT_WEB_MODEL_ID } from "../../../src/adapters/chatgpt-web/model";
import { CODEX_TOOL_CALLS_FENCE } from "../../../src/adapters/chatgpt-web/tools/native-tool-call-block";
import { TurnBroker } from "../../../src/adapters/chatgpt-web/tools/turn-broker";
import { defaultBrokerEndpoint, defaultConfig } from "../../../src/config";
import { withQueuedRequest } from "../../../src/browser/request-queue-client";
import { StandaloneRequestQueue, inspectStandaloneRequestQueue } from "../../../src/browser/standalone-request-queue";
import { encodeCompactionSummary } from "../../../src/responses/compaction";
import { buildResponseJSON } from "../../../src/responses/json";
import { parseRequest } from "../../../src/responses/parser";
import { bridgeToResponsesSSE } from "../../../src/responses/stream";
import { responseRequest } from "../../../src/server";
import type { AdapterEvent, CodexParsedRequest, CodexProviderConfig } from "../../../src/types";

type Mode = "native-tools" | "browser-only" | "mcp-bridge";
type ResponseBody = {
  status: string;
  output: Array<{ type: string; phase?: string; content?: Array<{ type: string; text?: string }> }>;
  incomplete_details?: { reason: string };
};

function finalText(events: AdapterEvent[]): string {
  return events.filter((event): event is Extract<AdapterEvent, { type: "text_delta" }> =>
    event.type === "text_delta" && event.phase !== "commentary").map(event => event.text).join("");
}

function outputText(response: ResponseBody): string {
  return response.output.filter(item => item.type === "message" && item.phase !== "commentary")
    .flatMap(item => item.content ?? []).filter(part => part.type === "output_text")
    .map(part => part.text ?? "").join("");
}

function terminalResponse(sse: string): ResponseBody {
  const terminals = sse.split("\n\n").flatMap(frame => {
    const data = frame.split("\n").find(line => line.startsWith("data: "))?.slice(6);
    if (!data || data === "[DONE]") return [];
    const parsed = JSON.parse(data) as { type?: string; response?: ResponseBody };
    return ["response.completed", "response.incomplete", "response.failed"].includes(parsed.type ?? "") ? [parsed] : [];
  });
  expect(terminals).toHaveLength(1);
  return terminals[0]!.response!;
}

async function assertIncompleteEncoding(events: AdapterEvent[], expected: string): Promise<void> {
  async function* source() { yield* events; }
  const json = buildResponseJSON(events, CHATGPT_WEB_MODEL_ID) as unknown as ResponseBody;
  const sse = terminalResponse(await new Response(bridgeToResponsesSSE(source(), CHATGPT_WEB_MODEL_ID)).text());
  for (const response of [json, sse]) {
    expect(response.status).toBe("incomplete");
    expect(response.incomplete_details?.reason).toBe("max_output_tokens");
    expect(outputText(response)).toBe(expected);
    expect(response.output.filter(item => ["function_call", "custom_tool_call", "tool_search_call", "compaction"].includes(item.type))).toEqual([]);
  }
}

interface Fixture {
  provider: CodexProviderConfig;
  parsed: CodexParsedRequest;
  starts: () => number;
  observe: (onEvent?: (event: AdapterEvent) => void) => Promise<AdapterEvent[]>;
  queueSnapshot: () => ReturnType<typeof inspectStandaloneRequestQueue>;
}

/** Only the browser worker is replaced; adapter journals, terminals and encoders stay real. */
async function withFakeWorker(
  mode: Mode,
  respond: (turn: BrowserTurn) => Promise<string>,
  check: (fixture: Fixture) => Promise<void>,
  queued = false,
): Promise<void> {
  const root = mkdtempSync(join(process.platform === "win32" ? tmpdir() : "/tmp", "w2h-incomplete-"));
  const id = randomUUID();
  const provider: CodexProviderConfig = {
    adapter: "chatgpt-web", baseUrl: `browser://incomplete-fixture-${id}`,
    chatgptWeb: {
      localToolsEnabled: mode === "mcp-bridge", nativeToolsEnabled: mode === "native-tools",
      solAvailable: true, extraHighAvailable: true, proAvailable: true,
      brokerSocketPath: defaultBrokerEndpoint(root),
      ...(mode === "mcp-bridge" ? { browserHost: "launcher" as const,
        browserHostDescriptorPath: join(root, "launcher.json"), runtimeParameters: DEFAULT_RUNTIME_PARAMETERS } : {}),
    },
  };
  const raw = {
    model: CHATGPT_WEB_MODEL_ID, stream: true, reasoning: { effort: "high" },
    client_metadata: { "x-codex-turn-metadata": JSON.stringify({
      request_kind: "turn", thread_id: `thread_${id}`, turn_id: `turn_${id}`,
      sandbox: "none", workspaces: { [root]: {} },
    }) },
    input: [
      { type: "message", role: "user", id: `env_${id}`,
        content: [{ type: "input_text", text: `<environment_context><cwd>${root}</cwd><sandbox_mode>danger-full-access</sandbox_mode></environment_context>` }],
        internal_chat_message_metadata_passthrough: { turn_id: `turn_${id}` } },
      { type: "message", role: "user", id: `instruction_${id}`,
        content: [{ type: "input_text", text: "Inspect the fixture and report the result." }],
        internal_chat_message_metadata_passthrough: { turn_id: `turn_${id}` } },
    ],
    ...(mode === "native-tools" ? { tools: [
      { type: "function", name: "exec_command", description: "Fixture native command", parameters: {
        type: "object", properties: { cmd: { type: "string" } }, required: ["cmd"],
      } },
    ] } : {}),
  };
  const parsed = parseRequest(raw);
  const worker = ChatGptBrowserWorker.forProvider(provider);
  const original = worker.run;
  const queueProfile = join(root, "fixture-profile.json");
  let queue: StandaloneRequestQueue | undefined;
  let starts = 0;
  worker.run = async turn => {
    const execute = async () => {
      starts += 1;
      const prepared = await turn.prepare();
      prepared.release();
      await turn.onSubmitted?.();
      return respond(turn);
    };
    return queue ? withQueuedRequest({ descriptorPath: queue, job: turn.scheduling!,
      traceId: turn.traceId, signal: turn.abortSignal, execute }) : execute();
  };
  try {
    if (queued) {
      writeFileSync(queueProfile, "{}");
      queue = await StandaloneRequestQueue.open(queueProfile);
    }
    await check({ provider, parsed, starts: () => starts, queueSnapshot: () => inspectStandaloneRequestQueue(queueProfile), observe: async onEvent => {
      const events: AdapterEvent[] = [];
      await createChatGptWebAdapter(provider).runTurn!(structuredClone(parsed), { headers: new Headers() }, event => {
        events.push(event);
        onEvent?.(event);
      });
      return events;
    } });
  } finally {
    worker.run = original;
    await TurnBroker.forSocket(provider.chatgptWeb!.brokerSocketPath!).close();
    await queue?.close();
    rmSync(root, { recursive: true, force: true });
  }
}

for (const mode of ["native-tools", "browser-only"] as const) {
  test(`${mode}: partial text and incomplete terminal replay without another browser send`, async () => {
    const partial = "Verified partial answer.\nThe remaining work is";
    await withFakeWorker(mode, async turn => {
      turn.onTextDelta(partial.slice(0, 16));
      await Bun.sleep(0);
      throw new ChatGptIncompleteResponse(partial);
    }, async fixture => {
      const first = await fixture.observe();
      expect(finalText(first)).toBe(partial);
      expect(first.filter(event => ["done", "error", "incomplete"].includes(event.type))).toEqual([
        expect.objectContaining({ type: "incomplete", reason: "max_output_tokens", retryable: false, endTurn: false }),
      ]);
      if (mode === "native-tools") expect((await fixture.queueSnapshot()).records).toEqual([
        expect.objectContaining({ nativeDelivery: expect.objectContaining({ deliveryState: "response_incomplete", sequence: 1 }) }),
      ]);
      const replay = await fixture.observe();
      expect(replay.filter(event => event.type !== "heartbeat")).toEqual(first.filter(event => event.type !== "heartbeat"));
      expect(fixture.starts()).toBe(1);
      await assertIncompleteEncoding(first, partial);
      await assertIncompleteEncoding(replay, partial);
      if (mode === "native-tools") expect((await fixture.queueSnapshot()).records).toEqual([
        expect.objectContaining({ nativeDelivery: expect.objectContaining({ deliveryState: "response_incomplete", sequence: 2 }) }),
      ]);
    }, mode === "native-tools");
  });

  test(`${mode}: commentary is separate from the incomplete final answer prefix`, async () => {
    const commentary = "I am inspecting the fixture.";
    const partial = "Verified answer fragment";
    let observed!: () => void;
    const commentarySeen = new Promise<void>(resolve => { observed = resolve; });
    try {
      await withFakeWorker(mode, async turn => {
        turn.onCommentary?.(commentary);
        await commentarySeen;
        throw new ChatGptIncompleteResponse(partial);
      }, async fixture => {
        const events = await fixture.observe(event => {
          if (event.type === "text_delta" && event.phase === "commentary" && event.text === commentary) observed();
        });
        expect(events).toContainEqual({ type: "text_delta", text: commentary, phase: "commentary" });
        expect(finalText(events)).toBe(partial);
        await assertIncompleteEncoding(events, partial);
        await assertIncompleteEncoding(await fixture.observe(), partial);
        expect(fixture.starts()).toBe(1);
      });
    } finally { observed(); }
  });
}

for (const mode of ["native-tools", "browser-only", "mcp-bridge"] as const) {
  test(`${mode}: real Responses JSON and SSE requests preserve partial text on an exact reconnect`, async () => {
    const partial = "Verified public content through the real adapter.";
    await withFakeWorker(mode, async turn => {
      turn.onTextDelta(partial);
      throw new ChatGptIncompleteResponse(partial);
    }, async fixture => {
      for (const stream of [false, true]) {
        const response = await responseRequest(new Request("http://127.0.0.1/v1/responses", {
          method: "POST", body: JSON.stringify({ ...fixture.parsed._rawBody as object, model: "chatgpt-web/high", stream }),
        }), defaultConfig(mode), () => createChatGptWebAdapter(fixture.provider), { rememberState: false });
        expect(response.status).toBe(200);
        const result = stream ? terminalResponse(await response.text()) : await response.json() as ResponseBody;
        expect(result.status).toBe("incomplete");
        expect(result.incomplete_details?.reason).toBe("max_output_tokens");
        expect(outputText(result)).toBe(partial);
        expect(result.output.filter(item => ["function_call", "custom_tool_call", "tool_search_call", "compaction"].includes(item.type))).toEqual([]);
      }
      expect(fixture.starts()).toBe(1);
    });
  });
}

for (const completeBlock of [false, true]) for (const visible of ["", "Verified prose."]) {
  test(`native incomplete ${completeBlock ? "complete" : "truncated"} tool block emits no calls (prose=${!!visible})`, async () => {
    const payload = `${visible}\n\`\`\`${CODEX_TOOL_CALLS_FENCE}\n`
      + (completeBlock ? '{"calls":[{"name":"exec_command","arguments":{"cmd":"echo MUST_NOT_EXECUTE"}}]}\n```'
        : '{"calls":[{"name":"exec_command","arguments":{"cmd":"MUST_NOT_EXECUTE');
    await withFakeWorker("native-tools", async turn => {
      turn.onTextDelta(payload);
      throw new ChatGptIncompleteResponse(payload);
    }, async fixture => {
      for (let attempt = 0; attempt < 2; attempt++) {
        const events = await fixture.observe();
        expect(events.filter(event => event.type.startsWith("tool_call"))).toEqual([]);
        expect(finalText(events)).toBe(visible);
        expect(JSON.stringify(events)).not.toContain("MUST_NOT_EXECUTE");
        await assertIncompleteEncoding(events, visible);
      }
      expect(fixture.starts()).toBe(1);
    });
  });
}

for (const failAt of ["text_delta", "incomplete"] as const) {
  test(`incomplete journal survives an observer write failure at ${failAt}`, async () => {
    const partial = "Replay the entire verified fragment.";
    const writeFailure = new Error("fixture observer disconnected");
    await withFakeWorker("native-tools", async () => { throw new ChatGptIncompleteResponse(partial); }, async fixture => {
      await expect(fixture.observe(event => { if (event.type === failAt) throw writeFailure; })).rejects.toBe(writeFailure);
      expect((await fixture.queueSnapshot()).records).toEqual([
        expect.objectContaining({ nativeDelivery: expect.objectContaining({ deliveryState: "write_failed", sequence: 1 }) }),
      ]);
      const replay = await fixture.observe();
      expect(finalText(replay)).toBe(partial);
      expect(replay.filter(event => event.type === "incomplete")).toHaveLength(1);
      expect(fixture.starts()).toBe(1);
      await assertIncompleteEncoding(replay, partial);
      expect((await fixture.queueSnapshot()).records).toEqual([
        expect.objectContaining({ nativeDelivery: expect.objectContaining({ deliveryState: "response_incomplete", sequence: 2 }) }),
      ]);
    }, true);
  });
}

for (const mode of ["native-tools", "mcp-bridge"] as const) for (const stream of [false, true]) {
  test(`${mode}: incomplete compaction cannot install history or authorize continuation (stream=${stream})`, async () => {
    const partial = "Uncommitted checkpoint fragment";
    await withFakeWorker(mode, async turn => {
      turn.onTextDelta(partial);
      throw new ChatGptIncompleteResponse(partial);
    }, async fixture => {
      const original = fixture.parsed._rawBody as { input: unknown[] };
      const input = structuredClone(original.input);
      const body = { ...original, model: "chatgpt-web/high", stream, input: [...input, { type: "compaction_trigger" }] };
      const send = () => responseRequest(new Request("http://127.0.0.1/v1/responses", {
        method: "POST", body: JSON.stringify(body),
      }), defaultConfig(mode), () => createChatGptWebAdapter(fixture.provider), { rememberState: false });
      for (let attempt = 0; attempt < 2; attempt++) {
        const response = await send();
        const result = stream ? terminalResponse(await response.text()) : await response.json() as ResponseBody;
        expect(["failed", "incomplete"]).toContain(result.status);
        expect(result.output ?? []).toEqual([]);
      }
      expect(fixture.starts()).toBe(1);
      expect(original.input).toEqual(input);
      const continuation = parseRequest({ ...original, input: [...input,
        { type: "compaction", encrypted_content: encodeCompactionSummary(partial) }] });
      expect(recoverCompactionInstruction(continuation, extractChatGptTurnIdentity(continuation))).toBeUndefined();
    });
  });
}
