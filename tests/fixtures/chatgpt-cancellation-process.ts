import assert from "node:assert/strict";
import { createChatGptWebAdapter, chatGptWebTraceId } from "../../src/adapters/chatgpt-web/adapter";
import { chatGptTurnSupersededError } from "../../src/adapters/chatgpt-web/adapter-error";
import { ChatGptBrowserWorker } from "../../src/adapters/chatgpt-web/browser/browser-worker";
import { chatGptTurnSessions } from "../../src/adapters/chatgpt-web/tools/turn-execution";
import { TurnBroker } from "../../src/adapters/chatgpt-web/tools/turn-broker";
import { defaultBrokerEndpoint } from "../../src/config";
import type { AdapterEvent, CodexParsedRequest, CodexProviderConfig } from "../../src/types";

// A separate Bun process is essential: the regression was an unobserved rejection after
// the Responses observer disconnected, which could terminate the whole shared daemon.
const root = process.env.WEB2HARNESS_HOME!;
const preparedBeforeCancel = process.argv[2] === "prepared";
const superseded = process.argv[3] === "superseded";
const environment = `<environment_context><cwd>${root}</cwd><filesystem><workspace_roots><root>${root}</root></workspace_roots><permission_profile type="managed"><file_system type="restricted"><entry access="read"><special>:root</special></entry></file_system></permission_profile></filesystem></environment_context>`;
function request(id: string): CodexParsedRequest {
  const messages = [environment, `Inspect the fixture ${id}`];
  return {
    modelId: "gpt-5.6-sol", stream: true, options: { reasoning: "high" },
    context: { tools: [{ name: "exec", description: "Native execution", parameters: {}, freeform: true }],
      messages: messages.map((content, timestamp) => ({ role: "user", content, timestamp })) },
    _rawBody: { prompt_cache_key: "thread_cancellation_fixture", client_metadata: {
      "x-codex-turn-metadata": JSON.stringify({ thread_id: "thread_cancellation_fixture", turn_id: id }),
    }, input: messages.map(text => ({ type: "message", role: "user", content: [{ type: "input_text", text }],
      internal_chat_message_metadata_passthrough: { turn_id: id } })) },
  };
}
const provider: CodexProviderConfig = { adapter: "chatgpt-web", baseUrl: "browser://cancellation-process",
  chatgptWeb: { brokerSocketPath: defaultBrokerEndpoint(root), localToolsEnabled: true, solAvailable: true } };
const broker = TurnBroker.forSocket(provider.chatgptWeb!.brokerSocketPath!);
const worker = ChatGptBrowserWorker.forProvider(provider);
const adapter = createChatGptWebAdapter(provider, { broker });
let started!: () => void;
const start = new Promise<void>(resolve => { started = resolve; });
let browserRuns = 0;
let physicalSettlements = 0;
worker.run = async turn => {
  browserRuns++;
  if (browserRuns === 1) {
    const prepared = preparedBeforeCancel ? await turn.prepare() : undefined;
    try {
      started();
      await new Promise<never>((_, reject) => {
        turn.abortSignal!.addEventListener("abort", () => reject(turn.abortSignal!.reason), { once: true });
      });
      throw new Error("Cancelled browser cannot complete");
    } finally { prepared?.release(); physicalSettlements++; }
  }
  const prepared = await turn.prepare();
  try {
    const fence = await turn.completionFence!.begin();
    assert.ok("revision" in fence);
    await turn.completionFence!.commit(fence.revision, "Next task completed");
    turn.onTextDelta("Next task completed");
    return "Next task completed";
  } finally { prepared.release(); physicalSettlements++; }
};
try {
  const input = request("turn_cancelled_fixture");
  const disconnect = new AbortController();
  const observed = adapter.runTurn!(input, { headers: new Headers(), abortSignal: disconnect.signal }, () => {});
  const observerResult = observed.then(() => undefined, error => error);
  await start;
  disconnect.abort();
  assert.equal((await observerResult)?.name, "AbortError");
  // The browser remains owned while the disconnected observer no longer awaits the token.
  assert.equal(physicalSettlements, 0);
  assert.equal(await chatGptTurnSessions.cancelTrace(chatGptWebTraceId(provider, input),
    superseded ? chatGptTurnSupersededError() : undefined), 1);
  await Bun.sleep(20); // Cross the runtime's unhandled-rejection checkpoint.
  assert.equal(physicalSettlements, 1);
  const events: AdapterEvent[] = [];
  await adapter.runTurn!(request("turn_next_fixture"), { headers: new Headers() }, event => events.push(event));
  assert.equal(events.filter(event => event.type === "text_delta").map(event => event.text).join(""), "Next task completed");
  assert.equal(events.at(-1)?.type, "done");
  assert.equal(browserRuns, 2);
  assert.equal(physicalSettlements, 2);
  console.log("CANCELLATION_PROCESS_OK");
} finally {
  chatGptTurnSessions.clear();
  await broker.close();
}
