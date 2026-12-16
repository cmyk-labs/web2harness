import { expect, spyOn, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { defaultBrokerEndpoint } from "../../../../src/config";
import { TurnBroker, RemoteTurnBroker } from "../../../../src/adapters/chatgpt-web/tools/turn-broker";
import { ChatGptExternalTurnProgress } from "../../../../src/adapters/chatgpt-web/tools/turn-progress";
import { TEXT_CONTINUATION_FEATURE, type TextContinuationReservation } from "../../../../src/adapters/chatgpt-web/tools/completion-fence";
import { LauncherBrowserHelperClient } from "../../../../src/adapters/chatgpt-web/browser/launcher-helper-client";
import type { BrowserTurn } from "../../../../src/adapters/chatgpt-web/browser/browser-worker";
import { LAUNCHER_BROWSER_HOST_KIND, LAUNCHER_BROWSER_IDLE_URL } from "../../../../src/browser/launcher-client";

function clientFixture(descriptorPath = "unused", helper?: string) {
  return new LauncherBrowserHelperClient({ appName: "IPC fixture", browserHost: "launcher",
    browserHostDescriptorPath: descriptorPath, browserHelperScriptPath: helper, storageStatePath: "unused",
    chromeExecutablePath: "unused", headed: false, autoApproveToolCalls: false, useSavedChats: false });
}
function turnFixture(overrides: Partial<BrowserTurn> = {}): BrowserTurn {
  return { traceId: "continuation_fixture", modelId: "gpt-6-sol",
    capabilities: { localToolsEnabled: true, solAvailable: true, extraHighAvailable: false, proAvailable: false },
    externalProgress: new ChatGptExternalTurnProgress(),
    prepare: async () => ({ text: "fixture", images: [], release() {} }), onTextDelta() {}, ...overrides };
}

test("helper and remote broker carry two owner reservations and one >5M aggregate commit through real IPC", async () => {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "w2h-helper-text-reserve-"));
  const broker = TurnBroker.forSocket(defaultBrokerEndpoint(root));
  const owner = new RemoteTurnBroker(broker.socketPath);
  const token = await broker.registerHandoff({ cwd: root, roots: [root], writableRoots: [],
    sandboxPolicy: { type: "readOnly", networkAccess: false }, tools: [] }, { allowBrowserReply: true });
  const helper = join(root, "helper.ts");
  writeFileSync(helper, `
    import { ChatGptBrowserWorker } from ${JSON.stringify(new URL("../../../../src/adapters/chatgpt-web/browser/browser-worker.ts", import.meta.url).href)};
    ChatGptBrowserWorker.prototype.run = async function(turn) {
      const fence = turn.completionFence;
      if (turn.traceId === "unsupported_fixture") {
        if (fence.reserveTextContinuation) throw new Error("Absent owner capability was invented");
        return "ordinary original turn";
      }
      if (turn.traceId.startsWith("reservation_cleanup_")) {
        try { await fence.reserveTextContinuation(0, 1); }
        finally { turn.onHeartbeat(); }
        throw new Error("Reservation unexpectedly acknowledged");
      }
      const initial = await fence.begin();
      const first = await fence.reserveTextContinuation(initial.revision, 1);
      const retry = await fence.reserveTextContinuation(initial.revision, 1);
      if (first.state !== "reserved" || retry.reservationId !== first.reservationId) throw new Error("Reservation replay changed");
      const second = await fence.reserveTextContinuation(initial.revision, 2);
      if (second.state !== "reserved" || second.reservationId === first.reservationId) throw new Error("Second reservation missing");
      const fresh = await fence.begin();
      if (fresh.revision !== initial.revision) throw new Error("Continuation invented MCP activity");
      const text = "PRIVATE_IPC_AGGREGATE_" + "段落🙂\\n".repeat(1_000_001);
      const committed = await fence.commit(fresh.revision, text, second.reservationId);
      if (committed.state !== "committed") throw new Error("Aggregate commit failed");
      // Hold settlement after commit. The adapter must still await the helper terminal result.
      await turn.onSendActivated();
      turn.onTextDelta(text);
      return text;
    };
    await import(${JSON.stringify(new URL("../../../../src/adapters/chatgpt-web/browser/browser-helper-main.ts", import.meta.url).href)});
  `);
  const descriptor = join(root, "launcher.json");
  writeFileSync(descriptor, JSON.stringify({ version: 3, kind: LAUNCHER_BROWSER_HOST_KIND, profile: "development", pid: process.pid,
    endpoint: "http://127.0.0.1:39001", control: { endpoint: "http://127.0.0.1:39002", token: "fixture-control-token-0123456789abcdefghijklmnop" },
    helper: { executable: process.execPath, script: helper }, partition: "persist:web2harness-dev-chatgpt",
    idleUrl: LAUNCHER_BROWSER_IDLE_URL, surfaceId: "launcher_surface_id_0123456789AB",
    surfaceTargets: { launcher_surface_id_0123456789AB: "fixture-target" }, createdAt: new Date().toISOString() }), { mode: 0o600 });
  const client = clientFixture(descriptor, helper);
  const logs: string[] = [], loggers = [spyOn(console, "error"), spyOn(console, "info")];
  for (const logger of loggers) logger.mockImplementation((...args) => { logs.push(args.join(" ")); });
  const settling = Promise.withResolvers<void>(), settle = Promise.withResolvers<void>();
  const deltas: string[] = [], reservations: TextContinuationReservation[] = [];
  let commits = 0, settled = false;
  try {
    const pending = client.run(turnFixture({
      completionFence: { begin: () => owner.beginCompletionFence(token),
        reserveTextContinuation: async (revision, attempt) => {
          const receipt = await owner.reserveTextContinuation(token, revision, attempt);
          reservations.push(receipt); return receipt;
        },
        commit: (revision, text, reservationId) => { commits++; return owner.commitCompletionFence(token, revision, text, reservationId); },
      },
      onSendActivated: () => { settling.resolve(); return settle.promise; }, onTextDelta: text => deltas.push(text),
    })).then(text => { settled = true; return text; });
    await settling.promise;
    expect(settled).toBe(false);
    expect(commits).toBe(1);
    expect(reservations.map(r => r.state)).toEqual(["reserved", "reserved", "reserved"]);
    settle.resolve();
    const text = await pending;
    expect(text).toBe("PRIVATE_IPC_AGGREGATE_" + "段落🙂\n".repeat(1_000_001));
    expect(text.length).toBeGreaterThan(5_000_000);
    expect(deltas).toEqual([text]);
    expect(await owner.deliverHandoff(token)).toEqual({ terminal: { kind: "final", answer: text }, requests: [] });
    await expect(client.run(turnFixture({ traceId: "unsupported_fixture", completionFence: {
      begin: () => owner.beginCompletionFence(token), commit: () => Promise.reject(new Error("Unexpected commit")),
    } }))).resolves.toBe("ordinary original turn");
    for (const mode of ["abort", "malformed"]) {
      const cancelledToken = await broker.registerHandoff({ cwd: root, roots: [root], writableRoots: [],
        sandboxPolicy: { type: "readOnly", networkAccess: false }, tools: [] }, { allowBrowserReply: true });
      const controller = new AbortController(), entered = Promise.withResolvers<void>(), acknowledge = Promise.withResolvers<void>();
      let workerSettled = false;
      const failure = client.run(turnFixture({ traceId: `reservation_cleanup_${mode}`, abortSignal: controller.signal,
        onHeartbeat: () => { workerSettled = true; }, completionFence: {
          begin: () => owner.beginCompletionFence(cancelledToken),
          reserveTextContinuation: async (revision, attempt) => {
            const receipt = await owner.reserveTextContinuation(cancelledToken, revision, attempt);
            entered.resolve();
            if (mode === "malformed") return { ...receipt, attempt: 0 } as unknown as TextContinuationReservation;
            await acknowledge.promise;
            return receipt;
          },
          commit: () => Promise.reject(new Error("Unexpected commit")),
        },
      })).then(() => { throw new Error("Expected reservation cancellation"); }, error => error);
      await entered.promise;
      if (mode === "abort") controller.abort();
      const error = await failure;
      expect(workerSettled).toBe(true);
      if (mode === "abort") expect(error.name).toBe("AbortError");
      else expect(error.message).toContain("Invalid daemon text continuation reservation");
      // Cancellation settles helper waiters; only normal owner retirement removes the lock.
      expect(await owner.reserveTextContinuation(cancelledToken, 0, 1)).toMatchObject({ state: "reserved" });
      acknowledge.resolve();
      await owner.revoke(cancelledToken);
    }
    await client.close();
    expect(logs.join("\n")).not.toContain("PRIVATE_IPC_AGGREGATE_");
  } finally {
    settle.resolve();
    try { await client.close(); await broker.close(); }
    finally {
      for (const logger of loggers) logger.mockRestore();
      expect(dirname(root)).toBe(realpathSync(tmpdir()));
      expect(basename(root).startsWith("w2h-helper-text-reserve-")).toBe(true);
      rmSync(root, { recursive: true });
    }
  }
}, 30_000);

test("old helper gets an ordinary run without the optional continuation capability", async () => {
  const client: any = clientFixture(), child = {};
  client.child = child;
  client.ensureChild = async () => {};
  client.handleLine(child, JSON.stringify({ type: "ready", features: ["progress", "tool-boundary-ack", "browser-reply-fence"] }));
  const sent: any[] = [];
  client.send = async (message: any) => {
    sent.push(message);
    if (message.type === "run") queueMicrotask(() => client.handleLine(child, JSON.stringify({ type: "result", id: message.id, text: "original" })));
  };
  await expect(client.run(turnFixture({ completionFence: { begin: async () => ({ state: "ready", revision: 0 }),
    reserveTextContinuation: async () => { throw new Error("Old helper must not authorize continuation"); },
    commit: async () => ({ state: "committed", revision: 0 }),
  } }))).resolves.toBe("original");
  expect(sent[0].turn).not.toHaveProperty("textContinuation");
});

test("late reservation acknowledgement cannot reopen an aborted helper turn", async () => {
  const client: any = clientFixture(), child = {};
  client.child = child;
  client.handleLine(child, JSON.stringify({ type: "ready", features: [TEXT_CONTINUATION_FEATURE] }));
  const reserve = Promise.withResolvers<TextContinuationReservation>(), sent: any[] = [];
  client.send = async (message: any) => { sent.push(message); };
  const controller = new AbortController();
  const pending = { turn: turnFixture({ abortSignal: controller.signal, completionFence: {
    begin: async () => ({ state: "ready", revision: 0 }), reserveTextContinuation: () => reserve.promise,
    commit: async () => ({ state: "committed", revision: 0 }),
  } }), reject() {} };
  client.pending.set("continuation_fixture", pending);
  client.handleLine(child, JSON.stringify({ type: "event", event: "text_continuation_reserve", id: "continuation_fixture",
    requestId: 1, expectedRevision: 0, attempt: 1 }));
  await Promise.resolve();
  controller.abort();
  reserve.resolve({ state: "reserved", reservationId: "continuation_" + "a".repeat(48), attempt: 1, revision: 0 });
  await reserve.promise;
  await Promise.resolve();
  await Promise.resolve();
  expect(sent).toEqual([]);
});

test.each([
  { expectedRevision: -1 }, { expectedRevision: 0.5 }, { attempt: 0 }, { attempt: "1" },
  { requestId: 0 }, { token: "PRIVATE_TOKEN_" },
])("malformed reservation event never reaches the owner: %j", changes => {
  const client: any = clientFixture(), child = {};
  client.child = child;
  let failed: Error | undefined;
  client.handleExit = (_child: unknown, error: Error) => { failed = error; };
  client.terminateChild = async () => {};
  client.handleLine(child, JSON.stringify({ type: "event", event: "text_continuation_reserve", id: "continuation_fixture",
    requestId: 1, expectedRevision: 0, attempt: 1, ...changes }));
  expect(failed?.message).toContain("text continuation request is invalid");
  expect(failed?.message).not.toContain("PRIVATE_TOKEN_");
});
