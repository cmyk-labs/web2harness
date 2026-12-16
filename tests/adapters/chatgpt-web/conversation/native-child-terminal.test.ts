import { expect, spyOn, test } from "bun:test";
import { appendFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_RUNTIME_PARAMETERS } from "../../../../launcher/shared/runtime-parameters.cjs";
import { closeNativeSubagentLifecycle, createChatGptWebAdapter } from "../../../../src/adapters/chatgpt-web/adapter";
import { CHATGPT_WEB_MODEL_ID } from "../../../../src/adapters/chatgpt-web/model";
import { ChatGptBrowserWorker } from "../../../../src/adapters/chatgpt-web/browser/browser-worker";
import { chatGptTurnSessions } from "../../../../src/adapters/chatgpt-web/tools/turn-execution";
import { TurnBroker } from "../../../../src/adapters/chatgpt-web/tools/turn-broker";
import { LAUNCHER_BROWSER_HOST_KIND, LAUNCHER_BROWSER_IDLE_URL } from "../../../../src/browser/launcher-client";
import { defaultBrokerEndpoint } from "../../../../src/config";
import type { AdapterEvent, CodexParsedRequest, CodexProviderConfig } from "../../../../src/types";
import { diagnosticContext, diagnosticReference } from "../../../../src/diagnostics";
import { parseDiagnosticLine, type DiagnosticRecord } from "../../../../launcher/shared/diagnostic-event.cjs";

for (const terminal of ["turn_aborted", "task_complete"] as const) {
  test(`shared adapter observes native child ${terminal} without an Interrupt hook (loopback fixture)`, async () => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), "w2h-native-child-terminal-")));
    const previousHome = process.env.CODEX_HOME;
    const threadId = crypto.randomUUID(), turnId = crypto.randomUUID(), parentThreadId = crypto.randomUUID();
    const token = crypto.randomUUID() + crypto.randomUUID(), releases: any[] = [];
    let retained = true, starts = 0;
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
      if (new URL(request.url).pathname !== "/v1/turn/release" || request.headers.get("authorization") !== `Bearer ${token}`) {
        return new Response("Unexpected fixture request", { status: 404 });
      }
      releases.push(await request.json());
      const released = Number(retained); retained = false; return Response.json({ released });
    } });
    const descriptor = join(home, "launcher.json");
    writeFileSync(descriptor, JSON.stringify({ version: 3, kind: LAUNCHER_BROWSER_HOST_KIND, profile: "development",
      pid: process.pid, endpoint: `http://127.0.0.1:${server.port}`, control: { endpoint: `http://127.0.0.1:${server.port}`, token },
      helper: { executable: process.execPath, script: import.meta.path }, partition: "persist:web2harness-dev-chatgpt",
      idleUrl: LAUNCHER_BROWSER_IDLE_URL, surfaceId: "launcher_surface_id_0123456789AB",
      surfaceTargets: { launcher_surface_id_0123456789AB: "fixture-owned-target" }, createdAt: new Date().toISOString(),
    }));
    const file = join(home, "sessions", "2026", "11", "23", `rollout-2026-11-23T04-24-22-${threadId}.jsonl`);
    mkdirSync(join(home, "sessions", "2026", "11", "23"), { recursive: true });
    writeFileSync(join(home, "config.toml"), `sqlite_home = ${JSON.stringify(home)}\n`);
    writeFileSync(file, JSON.stringify({ type: "session_meta", payload: { id: threadId, parent_thread_id: parentThreadId,
      thread_source: "subagent", source: { subagent: { thread_spawn: { parent_thread_id: parentThreadId, depth: 1 } } } } }) + "\n");
    const provider: CodexProviderConfig = { adapter: "chatgpt-web", baseUrl: `browser://native-terminal-${home}`,
      chatgptWeb: { browserHost: "launcher", browserHostDescriptorPath: descriptor, brokerSocketPath: defaultBrokerEndpoint(home),
        runtimeParameters: DEFAULT_RUNTIME_PARAMETERS, localToolsEnabled: false, nativeToolsEnabled: true, solAvailable: true } };
    const input = [{ type: "message", role: "user", content: [{ type: "input_text", text: "Read the fixture" }],
      internal_chat_message_metadata_passthrough: { turn_id: turnId } }];
    const parsed: CodexParsedRequest = { modelId: CHATGPT_WEB_MODEL_ID, _chatgptModelFamily: "6", stream: true,
      options: { reasoning: "high" }, context: { source: { input, controls: {} },
        messages: [{ role: "user", content: "Read the fixture", timestamp: 1 }],
        tools: [{ name: "exec_command", description: "Read only", parameters: { type: "object", properties: { cmd: { type: "string" } }, required: ["cmd"] } }],
      }, _rawBody: { input, client_metadata: { "x-codex-turn-metadata": JSON.stringify({ request_kind: "turn", thread_id: threadId,
        turn_id: turnId, parent_thread_id: parentThreadId, agent_name: "/root", subagent_kind: "thread_spawn", sandbox_mode: "read-only", workspaces: { [home]: {} } }) } } };
    const worker = ChatGptBrowserWorker.forProvider(provider), original = worker.run;
    worker.run = async turn => {
      starts++; turn.onQueueDispatched?.();
      const answer = '```codex_tool_calls\n{"calls":[{"name":"exec_command","arguments":{"cmd":"echo fixture"}}]}\n```';
      turn.onTextDelta(answer); return answer;
    };
    process.env.CODEX_HOME = home;
    const diagnostics: DiagnosticRecord[] = [];
    const log = spyOn(console, "error").mockImplementation((value: unknown) => {
      const record = parseDiagnosticLine(String(value));
      if (record?.event.startsWith("codex.subagent_")) diagnostics.push(record);
    });
    try {
      const events: AdapterEvent[] = [];
      await diagnosticContext.run({ requestId: "initial-http-request-not-the-terminal-owner" }, () =>
        createChatGptWebAdapter(provider).runTurn!(parsed, { headers: new Headers() }, event => { events.push(event); }));
      expect(events.some(event => event.type === "tool_call_start")).toBe(true);
      expect(releases).toHaveLength(0); expect(retained).toBe(true);
      // This is a native rollout fixture, not an operator /admin/interrupt-turn call.
      appendFileSync(file, JSON.stringify({ type: "event_msg", payload: { type: terminal, turn_id: turnId } }) + "\n");
      const deadline = Date.now() + 4000;
      while (retained && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 25));
      expect(retained).toBe(false); expect(releases).toHaveLength(1);
      expect(releases[0].traceId).toMatch(/^[a-f0-9]{12}$/);
      expect(releases[0].conversationKey).toMatch(/^[a-f0-9]{64}$/);
      expect(starts).toBe(1);
      const observed = diagnostics.find(record => record.event === "codex.subagent_terminal_observed");
      expect(observed?.detail.groupId).toBe(diagnosticReference(threadId));
      expect(observed?.detail.roundRef).toBe(diagnosticReference(turnId));
      expect(observed?.detail.requestId).toBeUndefined();
      expect(JSON.stringify(diagnostics)).not.toContain(threadId);
    } finally {
      log.mockRestore();
      closeNativeSubagentLifecycle();
      await chatGptTurnSessions.cancelNativeTurn(threadId, turnId, new Error("Owned fixture teardown")).settlement;
      worker.run = original;
      await TurnBroker.forSocket(provider.chatgptWeb!.brokerSocketPath!).close();
      if (previousHome === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = previousHome;
      server.stop(true);
      if (realpathSync(home) !== home) throw new Error("Fixture ownership changed");
      rmSync(home, { recursive: true });
    }
  }, 10000);
}
