import { expect, spyOn, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { ChatGptCompactionHandoffAccepted, ChatGptIncompleteResponse, ChatGptWebAdapterError } from "../../../../src/adapters/chatgpt-web/adapter-error";
import { browserHelperError } from "../../../../src/adapters/chatgpt-web/browser/browser-helper-error";
import { LauncherBrowserHelperClient } from "../../../../src/adapters/chatgpt-web/browser/launcher-helper-client";
import type { BrowserTurn } from "../../../../src/adapters/chatgpt-web/browser/browser-worker";
import { LAUNCHER_BROWSER_HOST_KIND, LAUNCHER_BROWSER_IDLE_URL } from "../../../../src/browser/launcher-client";
import { diagnosticError } from "../../../../src/diagnostics";
import { attachInterruption, readInterruption } from "../../../../src/interruption-diagnostics";
import { parseDiagnosticLine } from "../../../../launcher/shared/diagnostic-event.cjs";

function fixtureClient(descriptorPath = "unused", helper?: string) {
  return new LauncherBrowserHelperClient({
    appName: "Helper IPC fixture", browserHost: "launcher", browserHostDescriptorPath: descriptorPath,
    browserHelperScriptPath: helper, storageStatePath: "unused", chromeExecutablePath: "unused",
    headed: false, autoApproveToolCalls: false, useSavedChats: false,
  });
}

function fixtureTurn(overrides: Partial<BrowserTurn> = {}): BrowserTurn {
  return {
    traceId: "incomplete_fixture", modelId: "gpt-6-sol",
    capabilities: { localToolsEnabled: false, solAvailable: true, extraHighAvailable: false, proAvailable: false },
    prepare: async () => ({ text: "fixture", images: [], release() {} }), onTextDelta() {}, ...overrides,
  };
}

function captureDiagnostics() {
  const lines: string[] = [];
  const spies = ["error", "info", "warn"].map(method => spyOn(console, method as "error" | "info" | "warn")
    .mockImplementation((...args: unknown[]) => { lines.push(args.join(" ")); }));
  return { lines, restore() { for (const spy of spies) spy.mockRestore(); } };
}

test("incomplete text and causes use the private terminal frame, with metadata-only diagnostics", () => {
  const logs = captureDiagnostics();
  try {
    const original = new ChatGptIncompleteResponse("PRIVATE_BODY_正文\n\"quoted\"\u0000🙂", "continuation_failed", 2,
      "zh-CN", new Error("PRIVATE_CAUSE_"));
    original.message = "PRIVATE_UI_MESSAGE_";
    const frame = browserHelperError("incomplete_fixture", original);
    expect(frame).toEqual({ type: "incomplete", id: "incomplete_fixture", text: original.text,
      reason: "continuation_failed", continuationCount: 2, message: original.message });
    const client: any = fixtureClient(), child = {};
    client.child = child;
    let received: unknown;
    let released = false;
    client.pending.set(frame.id, { turn: fixtureTurn(), context: {},
      prepared: { release() { released = true; } },
      resolve() { throw new Error("Incomplete response resolved as complete"); },
      reject(error: unknown) { expect(released).toBe(true); received = error; } });
    client.handleLine(child, JSON.stringify(frame));
    expect(received).toBeInstanceOf(ChatGptIncompleteResponse);
    expect(received).toMatchObject({ text: original.text, reason: original.reason, continuationCount: 2,
      message: original.message, status: 502, errorType: "upstream_error", code: "chatgpt_output_limit", retryable: false });
    expect(received).not.toHaveProperty("cause");
    expect(client.pending.size).toBe(0);
    expect(logs.lines.map(line => parseDiagnosticLine(line)?.event)).toEqual([
      "browser.helper_incomplete", "browser.helper_incomplete_received",
    ]);
    expect(logs.lines.join("\n")).not.toContain("PRIVATE_");
  } finally { logs.restore(); }
});

test("real helper stdio preserves incomplete results of every reason/count after worker settlement", async () => {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "w2h-helper-incomplete-"));
  const helper = join(root, "helper.ts");
  writeFileSync(helper, `
    import { ChatGptBrowserWorker } from ${JSON.stringify(new URL("../../../../src/adapters/chatgpt-web/browser/browser-worker.ts", import.meta.url).href)};
    import { ChatGptIncompleteResponse } from ${JSON.stringify(new URL("../../../../src/adapters/chatgpt-web/adapter-error.ts", import.meta.url).href)};
    // No browser/launcher actions: exercise the real helper entry point and both IPC directions.
    ChatGptBrowserWorker.prototype.run = async function(turn) {
      await turn.onPreparedSelected(false);
      const prepared = await turn.prepare();
      try {
        throw new ChatGptIncompleteResponse(prepared.text,
          turn.traceId.includes("max_output_tokens") ? "max_output_tokens" : "continuation_failed",
          Number(turn.traceId.slice(-1)), turn.uiLanguage, new Error("PRIVATE_CAUSE_"));
      } finally {
        // The parent controls this acknowledgement to prove the terminal result awaits settlement.
        await turn.onSendActivated();
      }
    };
    await import(${JSON.stringify(new URL("../../../../src/adapters/chatgpt-web/browser/browser-helper-main.ts", import.meta.url).href)});
  `);
  const descriptor = join(root, "launcher.json");
  writeFileSync(descriptor, JSON.stringify({
    version: 3, kind: LAUNCHER_BROWSER_HOST_KIND, profile: "development", pid: process.pid,
    endpoint: "http://127.0.0.1:39001",
    control: { endpoint: "http://127.0.0.1:39002", token: "fixture-control-token-0123456789abcdefghijklmnop" },
    helper: { executable: process.execPath, script: helper }, partition: "persist:web2harness-dev-chatgpt",
    idleUrl: LAUNCHER_BROWSER_IDLE_URL, surfaceId: "launcher_surface_id_0123456789AB",
    surfaceTargets: { launcher_surface_id_0123456789AB: "fixture-target" }, createdAt: new Date().toISOString(),
  }), { mode: 0o600 });
  const client = fixtureClient(descriptor, helper);
  const logs = captureDiagnostics();
  try {
    for (const reason of ["max_output_tokens", "continuation_failed"] as const) {
      for (const continuationCount of [0, 1, 2]) {
        const text = reason === "continuation_failed" && continuationCount === 2
          ? "PRIVATE_BODY_" + "段落🙂\n".repeat(1_000_001)
          : continuationCount === 0 ? "" : "PRIVATE_BODY_\n  正文🙂\r\n\"quote\"\\\u0000 ";
        const language = continuationCount === 1 ? "zh-CN" : "en";
        const settling = Promise.withResolvers<void>(), settle = Promise.withResolvers<void>();
        let released = false, completed = false;
        const deltas: string[] = [];
        const result = client.run(fixtureTurn({
          traceId: `incomplete_${reason}_${continuationCount}`, uiLanguage: language,
          prepare: async () => ({ text, images: [], release() { released = true; } }),
          onSendActivated: () => { settling.resolve(); return settle.promise; },
          onTextDelta: delta => deltas.push(delta),
        })).then(() => { throw new Error("Incomplete response resolved as complete"); }, error => {
          completed = true; return error;
        });
        await settling.promise;
        expect(completed).toBe(false);
        expect(released).toBe(false);
        settle.resolve();
        const received = await result;
        expect(received).toBeInstanceOf(ChatGptIncompleteResponse);
        expect(received).toMatchObject({ text, reason, continuationCount,
          message: new ChatGptIncompleteResponse("", reason, continuationCount, language).message });
        expect(released).toBe(true);
        expect(deltas).toEqual([]);
      }
    }
    await client.close();
    expect(logs.lines.join("\n")).not.toContain("PRIVATE_");
    expect(logs.lines.filter(line => parseDiagnosticLine(line)?.event === "browser.helper_incomplete")).toHaveLength(6);
    expect(logs.lines.filter(line => parseDiagnosticLine(line)?.event === "browser.helper_incomplete_received")).toHaveLength(6);
  } finally {
    try { await client.close(); }
    finally {
      logs.restore();
      expect(dirname(root)).toBe(realpathSync(tmpdir()));
      expect(basename(root).startsWith("w2h-helper-incomplete-")).toBe(true);
      rmSync(root, { recursive: true });
    }
  }
}, 30_000);

const validFrame = { type: "incomplete", id: "incomplete_fixture", text: "PRIVATE_BODY_",
  reason: "max_output_tokens", continuationCount: 0, message: "Answer incomplete" };
const malformedFrames: Array<[string, Record<string, unknown>]> = [
  ...["id", "text", "reason", "continuationCount", "message"].map(key => [
    `missing ${key}`, Object.fromEntries(Object.entries(validFrame).filter(([field]) => field !== key)),
  ] as [string, Record<string, unknown>]),
  ...[
    { id: "" }, { id: 1 }, { text: null }, { text: ["PRIVATE_BODY_"] },
    { reason: "PRIVATE_REASON_" }, { reason: null }, { continuationCount: -1 },
    { continuationCount: 3 }, { continuationCount: 0.5 }, { continuationCount: "1" },
    { continuationCount: null }, { message: null }, { message: "" }, { message: {} },
    { cause: "PRIVATE_CAUSE_" }, { status: 502 }, { diagnosticRef: "diag-" + "a".repeat(24) },
  ].map((changes, index) => [`invalid field ${index}`, { ...validFrame, ...changes }] as [string, Record<string, unknown>]),
];

test.each(malformedFrames)("malformed incomplete frame rejects %s without exposing payload", (_name, frame) => {
  const client: any = fixtureClient(), child = {};
  client.child = child;
  let failure: Error | undefined, terminated = false;
  // Observe protocol rejection without contacting a launcher or controlling any real process.
  client.handleExit = (_child: unknown, error: Error) => { failure = error; };
  client.terminateChild = async () => { terminated = true; };
  client.handleLine(child, JSON.stringify(frame));
  expect(failure?.message).toContain("invalid protocol data");
  expect(failure).not.toBeInstanceOf(ChatGptIncompleteResponse);
  expect(JSON.stringify(diagnosticError(failure))).not.toContain("PRIVATE_");
  expect(terminated).toBe(true);
});

test("invalid JSON cannot leak private frame excerpts through parse diagnostics", () => {
  const client: any = fixtureClient(), child = {};
  client.child = child;
  let failure: Error | undefined;
  client.handleExit = (_child: unknown, error: Error) => { failure = error; };
  client.terminateChild = async () => {};
  client.handleLine(child, '{"type":"incomplete","text":PRIVATE_BODY_}');
  expect(failure?.message).toContain("not valid JSON");
  expect(JSON.stringify(diagnosticError(failure))).not.toContain("PRIVATE_");
});

test.each(["signal", "compaction", "lookalike", "local"])("%s termination preserves the correct late incomplete outcome after settlement", async source => {
  const logs = captureDiagnostics();
  const client: any = fixtureClient(), child = {};
  client.child = child;
  client.ensureChild = async () => {};
  const sent: string[] = [], dispatched = Promise.withResolvers<void>();
  client.send = async (message: { type: string }) => { sent.push(message.type); if (message.type === "run") dispatched.resolve(); };
  const controller = new AbortController();
  let received: unknown, released = false;
  try {
    const result = client.run(fixtureTurn({ abortSignal: controller.signal })).then(
      () => { throw new Error("Cancelled response resolved as complete"); }, (error: unknown) => { received = error; });
    await dispatched.promise;
    const pending = client.pending.get(validFrame.id);
    pending.prepared = { release() { released = true; } };
    const progress = pending.progressForwarding;
    const localError = new Error("Local protocol failed");
    if (source === "local") client.abortWithLocalFailure(validFrame.id, localError, pending);
    else controller.abort(source === "compaction" ? new ChatGptCompactionHandoffAccepted()
      : source === "lookalike" ? new DOMException(new ChatGptCompactionHandoffAccepted().message, "AbortError") : undefined);
    expect(sent).toEqual(["run", "abort"]);
    expect(received).toBeUndefined();
    expect(released).toBe(false);
    expect(client.pending.size).toBe(1);
    client.handleLine(child, JSON.stringify(validFrame));
    await result;
    if (source === "compaction") {
      expect(received).toBeInstanceOf(ChatGptIncompleteResponse);
      expect(received).toMatchObject({ text: validFrame.text, reason: validFrame.reason, code: "chatgpt_output_limit" });
      expect(readInterruption(received)).toBeUndefined();
    } else {
      if (source === "local") expect(received).toBe(localError);
      else expect(received).toMatchObject({ name: "AbortError" });
      expect(received).not.toBeInstanceOf(ChatGptIncompleteResponse);
      expect(readInterruption(received)?.firstEventId).toBe(readInterruption(pending)?.firstEventId);
    }
    expect(released).toBe(true);
    expect(progress.signal.aborted).toBe(true);
    expect(client.pending.size).toBe(0);
    expect(logs.lines.join("\n")).not.toContain("PRIVATE_");
  } finally { logs.restore(); }
});

test.each([false, true])("legacy helper AbortError under accepted compaction retains exact acknowledgement identity (matches=%s)", matches => {
  const logs = captureDiagnostics();
  try {
    const client: any = fixtureClient(), child = {}, controller = new AbortController();
    const accepted = new ChatGptCompactionHandoffAccepted();
    controller.abort(accepted);
    client.child = child;
    let received: unknown;
    client.pending.set(validFrame.id, { turn: fixtureTurn({ abortSignal: controller.signal }),
      reject(error: unknown) { received = error; } });
    const message = matches ? accepted.message : "Independent browser cancellation";
    client.handleLine(child, JSON.stringify({ type: "error", id: validFrame.id, name: "AbortError", message }));
    expect(received).toBeInstanceOf(ChatGptWebAdapterError);
    expect(received).not.toBeInstanceOf(DOMException);
    expect(received).toMatchObject({ name: "AbortError", message, status: 499,
      errorType: "client_closed_request", code: "client_cancelled", retryable: false });
    expect(client.pending.size).toBe(0);
  } finally { logs.restore(); }
});

test("ordinary helper errors retain remote metadata, diagnostic references, interruption and legacy compatibility", () => {
  const logs = captureDiagnostics();
  try {
    const firstEventId = crypto.randomUUID();
    const interruption = { eventId: firstEventId, firstEventId, origin: "queue_interrupt", at: new Date().toISOString() };
    const remote = { kind: "rate_limit" as const, source: "connector" as const, status: 429, retryAfterMs: 2500 };
    const structured = new ChatGptWebAdapterError("Remote rate limit", {
      status: 502, errorType: "upstream_error", code: "mcp_remote_rate_limited", retryable: false, mcpRemote: remote,
    });
    const cancelled = new ChatGptWebAdapterError("cancelled", {
      status: 499, errorType: "client_closed_request", code: "client_cancelled", retryable: false,
    });
    const outputLimit = new ChatGptWebAdapterError("legacy output limit", {
      status: 502, errorType: "server_error", code: "chatgpt_output_limit", retryable: false,
    });
    for (const original of [structured, cancelled, outputLimit, new DOMException("cancelled", "AbortError"), new Error("ordinary")]) {
      attachInterruption(original, interruption);
      const frame = browserHelperError(validFrame.id, original);
      expect(frame.type).toBe("error");
      if (frame.type !== "error") throw new Error("Unexpected private result");
      expect(frame.diagnosticRef).toMatch(/^diag-[a-f0-9]{24}$/);
      const client: any = fixtureClient(), child = {};
      client.child = child;
      let received: unknown;
      client.pending.set(validFrame.id, { turn: fixtureTurn(), reject(error: unknown) { received = error; } });
      client.handleLine(child, JSON.stringify(frame));
      expect(received).not.toBeInstanceOf(ChatGptIncompleteResponse);
      expect(received).toMatchObject({ message: original.message, diagnosticRef: frame.diagnosticRef });
      expect(readInterruption(received)).toEqual(interruption);
      if (original instanceof ChatGptWebAdapterError) expect(received).toMatchObject({
        status: original.status, errorType: original.errorType, code: original.code, retryable: original.retryable,
        ...(original === structured ? { mcpRemote: remote } : {}),
      });
      if (original.name === "AbortError") expect(received).toMatchObject({ name: "AbortError", status: 499, code: "client_cancelled" });
    }
    const client: any = fixtureClient(), child = {};
    client.child = child;
    let received: unknown;
    client.pending.set(validFrame.id, { turn: fixtureTurn(), reject(error: unknown) { received = error; } });
    client.handleLine(child, JSON.stringify({ type: "error", id: validFrame.id, message: "legacy failure" }));
    expect(received).toMatchObject({ message: "legacy failure" });
  } finally { logs.restore(); }
});
