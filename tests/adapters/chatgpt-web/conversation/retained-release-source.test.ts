import { expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_RUNTIME_PARAMETERS } from "../../../../launcher/shared/runtime-parameters.cjs";
import { chatGptWebExecutionNamespace, createChatGptWebAdapter } from "../../../../src/adapters/chatgpt-web/adapter";
import { CHATGPT_WEB_MODEL_ID } from "../../../../src/adapters/chatgpt-web/model";
import { ChatGptBrowserWorker } from "../../../../src/adapters/chatgpt-web/browser/browser-worker";
import {
  chatGptConversationKey, forgetRetainedConversationSource, rememberRetainedConversationSource,
  retainedConversationInputTokens,
} from "../../../../src/adapters/chatgpt-web/conversation/conversation-key";
import { TurnBroker } from "../../../../src/adapters/chatgpt-web/tools/turn-broker";
import { chatGptTurnSessions } from "../../../../src/adapters/chatgpt-web/tools/turn-execution";
import { LAUNCHER_BROWSER_HOST_KIND, LAUNCHER_BROWSER_IDLE_URL } from "../../../../src/browser/launcher-client";
import { defaultBrokerEndpoint } from "../../../../src/config";
import type { AdapterEvent, CodexParsedRequest, CodexProviderConfig } from "../../../../src/types";

test("a rejected reply loses reuse eligibility even when the owned physical release fails", async () => {
  const root = realpathSync(mkdtempSync(join(realpathSync(process.platform === "win32" ? tmpdir() : "/tmp"), "w2h-release-source-")));
  let healthy = false, releases = 0, starts = 0;
  const token = crypto.randomUUID() + crypto.randomUUID(), bodies: unknown[] = [];
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
    if (new URL(req.url).pathname !== "/v1/turn/release" || req.headers.get("authorization") !== `Bearer ${token}`) {
      return new Response("unexpected fixture request", { status: 404 });
    }
    releases++;
    bodies.push(await req.json());
    return healthy ? Response.json({ released: 1 }) : Response.json({ error: "fixture offline" }, { status: 503 });
  } });
  const descriptor = join(root, "launcher.json");
  writeFileSync(descriptor, JSON.stringify({ version: 3, kind: LAUNCHER_BROWSER_HOST_KIND, profile: "development",
    pid: process.pid, endpoint: `http://127.0.0.1:${server.port}`,
    control: { endpoint: `http://127.0.0.1:${server.port}`, token },
    helper: { executable: process.execPath, script: import.meta.path }, partition: "persist:web2harness-dev-chatgpt",
    idleUrl: LAUNCHER_BROWSER_IDLE_URL, surfaceId: "launcher_surface_id_0123456789AB",
    surfaceTargets: { launcher_surface_id_0123456789AB: "fixture-owned-target" }, createdAt: new Date().toISOString(),
  }), { mode: 0o600 });
  const provider: CodexProviderConfig = { adapter: "chatgpt-web", baseUrl: `browser://release-source-${root}`,
    chatgptWeb: { browserHost: "launcher", browserHostDescriptorPath: descriptor,
      brokerSocketPath: defaultBrokerEndpoint(root), runtimeParameters: DEFAULT_RUNTIME_PARAMETERS,
      localToolsEnabled: false, nativeToolsEnabled: true, solAvailable: true } };
  const turnId = crypto.randomUUID();
  const input = [{ type: "message", role: "user", content: [{ type: "input_text", text: "fixture" }],
    internal_chat_message_metadata_passthrough: { turn_id: turnId } }];
  const parsed: CodexParsedRequest = { modelId: CHATGPT_WEB_MODEL_ID, _chatgptModelFamily: "6", stream: true, options: { reasoning: "high" },
    context: { messages: [{ role: "user", content: "fixture", timestamp: 1 }], source: { input, controls: {} } },
    _rawBody: { input, client_metadata: { "x-codex-turn-metadata": JSON.stringify({ thread_id: crypto.randomUUID(), turn_id: turnId }) } },
  };
  const namespace = chatGptWebExecutionNamespace(provider), key = chatGptConversationKey(parsed, namespace)!;
  const worker = ChatGptBrowserWorker.forProvider(provider), original = worker.run;
  worker.run = async turn => {
    starts++;
    turn.onQueueDispatched?.();
    const answer = "```codex_tool_calls\nnot-json\n```";
    turn.onTextDelta(answer);
    return answer;
  };
  try {
    expect(key).toMatch(/^[a-f0-9]{64}$/);
    rememberRetainedConversationSource(parsed, namespace, key, { answer: "previous usable response" });
    expect(retainedConversationInputTokens(parsed, namespace)).toBeDefined();
    const events: AdapterEvent[] = [];
    const failure = await createChatGptWebAdapter(provider).runTurn!(parsed, { headers: new Headers() }, event => { events.push(event); })
      .then(() => undefined, (error: unknown) => error);
    expect(JSON.stringify({ error: failure instanceof Error ? failure.message : failure, events })).toContain("fixture offline");
    expect(starts).toBe(1);
    expect(releases).toBe(1);
    expect(bodies[0]).toEqual({ conversationKey: key });
    expect(events.some(event => event.type === "done")).toBeFalse();
    expect(retainedConversationInputTokens(parsed, namespace)).toBeUndefined();
  } finally {
    healthy = true;
    try { await chatGptTurnSessions.retireConversationAndWait(key); }
    finally {
      worker.run = original;
      forgetRetainedConversationSource(key);
      await TurnBroker.forSocket(provider.chatgptWeb!.brokerSocketPath!).close();
      server.stop(true);
      if (realpathSync(root) !== root) throw new Error("Fixture root ownership changed");
      rmSync(root, { recursive: true });
    }
  }
});
