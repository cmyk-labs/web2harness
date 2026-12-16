import { afterEach, expect, spyOn, test } from "bun:test";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { createServer } from "node:net";
import { defaultBrokerEndpoint } from "../../../../src/config";
import { toolIdentityKey } from "../../../../src/types";
import { TurnBroker, RemoteTurnBroker, callTurnBroker } from "../../../../src/adapters/chatgpt-web/tools/turn-broker";
import { isTextContinuationReservation, type TextContinuationReservation } from "../../../../src/adapters/chatgpt-web/tools/completion-fence";
import { HANDOFF_V1, HANDOFF_V2, type HandoffProtocol } from "../../../../launcher/shared/handoff-protocol.cjs";
import { parseDiagnosticLine } from "../../../../launcher/shared/diagnostic-event.cjs";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
function fixture() {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "w2h-tr-"));
  const broker = TurnBroker.forSocket(defaultBrokerEndpoint(root));
  const environment = { cwd: root, roots: [root], writableRoots: [],
    sandboxPolicy: { type: "readOnly" as const, networkAccess: false },
    tools: [{ name: "read_fixture", description: "Read fixture", parameters: { type: "object" } }] };
  const owner = new RemoteTurnBroker(broker.socketPath);
  cleanups.push(async () => {
    await broker.close();
    expect(dirname(root)).toBe(realpathSync(tmpdir()));
    expect(basename(root).startsWith("w2h-tr-")).toBe(true);
    rmSync(root, { recursive: true });
  });
  return { root, broker, owner, environment };
}
function reserved(value: TextContinuationReservation) {
  expect(value.state).toBe("reserved");
  if (value.state !== "reserved") throw new Error("Expected reservation");
  return value;
}
const call = { name: "read_fixture", arguments: {} };
const claim = (broker: TurnBroker, token: string, protocol: HandoffProtocol = HANDOFF_V1) =>
  callTurnBroker<{ bindingId: string; activityId: string; environment: unknown; roundState: { round_id: string } }>(broker.socketPath,
    { method: "claim", token, protocol });
const complete = (broker: TurnBroker, token: string, activityId: string) =>
  callTurnBroker(broker.socketPath, { method: "activity_complete", token, activityId });

test.each([HANDOFF_V1, HANDOFF_V2])("%s reserves twice, idempotently, without inventing MCP activity or reopening old reservations", async protocol => {
  const { broker, owner, environment } = fixture();
  await broker.listen();
  const token = await owner.registerHandoff(environment, { protocol, allowBrowserReply: true });
  expect(await owner.reserveTextContinuation(token, 0, 2)).toEqual({ state: "denied", reason: "attempt_out_of_order" });
  expect(await owner.reserveTextContinuation(token, 1, 1)).toEqual({ state: "revision_changed" });
  const first = reserved(await owner.reserveTextContinuation(token, 0, 1));
  expect(first).toMatchObject({ attempt: 1, revision: 0 });
  expect(await owner.reserveTextContinuation(token, 0, 1)).toEqual(first);
  expect(await owner.reserveTextContinuation(token, 1, 1)).toEqual({ state: "revision_changed" });
  expect(await owner.beginCompletionFence(token)).toEqual({ state: "ready", revision: 0 });
  expect(broker.retireUnreceivedHandoff(token)).toBe(false);
  await expect(claim(broker, token, protocol)).rejects.toThrow("blocked during text continuation");
  await expect(owner.commitCompletionFence(token, 0, "premature")).rejects.toThrow("current owner reservation");
  const second = reserved(await owner.reserveTextContinuation(token, 0, 2));
  expect(second.reservationId).not.toBe(first.reservationId);
  expect(await owner.reserveTextContinuation(token, 0, 2)).toEqual(second);
  expect(await owner.reserveTextContinuation(token, 0, 1)).toEqual({ state: "denied", reason: "stale_reservation" });
  expect(await owner.reserveTextContinuation(token, 0, 4)).toEqual({ state: "denied", reason: "attempt_out_of_order" });
  await expect(owner.commitCompletionFence(token, 0, "old", first.reservationId)).rejects.toThrow("current owner reservation");
  expect(await owner.beginCompletionFence(token)).toEqual({ state: "ready", revision: 0 });
  expect(await owner.commitCompletionFence(token, 0, "aggregate", second.reservationId)).toMatchObject({ state: "committed" });
  expect(await owner.reserveTextContinuation(token, 0, 2)).toEqual({ state: "denied", reason: "terminal" });
  await expect(owner.commitCompletionFence(token, 0, "conflicting", second.reservationId)).rejects.toThrow("Conflicting");
});

test("an existing claim wins admission; after it settles the lock blocks every old-binding execution path", async () => {
  const { broker, owner, environment } = fixture();
  const token = await broker.registerHandoff(environment, { allowBrowserReply: true });
  const held = await claim(broker, token);
  expect(await owner.reserveTextContinuation(token, 1, 1)).toEqual({ state: "busy" });
  await complete(broker, token, held.activityId);
  expect(await owner.reserveTextContinuation(token, 1, 1)).toEqual({ state: "revision_changed" });
  const lock = reserved(await owner.reserveTextContinuation(token, 2, 1));
  for (const method of ["handoff_submit", "handoff_yield", "handoff_finish", "invoke"] as const) {
    await expect(callTurnBroker(broker.socketPath, { method, bindingId: held.bindingId, activityId: held.activityId,
      protocol: HANDOFF_V1, submissionId: "late", calls: [call], sealOnSubmit: true, batchId: "late",
      finalAnswer: "late", wireName: "read_fixture", arguments: {} })).rejects.toThrow("blocked during text continuation");
  }
  // Readback and teardown retain their existing semantics; there is no unlock operation.
  expect(await callTurnBroker<unknown>(broker.socketPath, { method: "resolve", bindingId: held.bindingId })).toEqual({ environment });
  await complete(broker, token, held.activityId);
  expect(await owner.beginCompletionFence(token)).toEqual({ state: "ready", revision: 2 });
  await expect(owner.commitCompletionFence(token, 1, "aggregate", lock.reservationId)).resolves.toMatchObject({ state: "revision_changed" });
  await callTurnBroker(broker.socketPath, { method: "release", bindingId: held.bindingId });
  await expect(owner.reserveTextContinuation(token, 2, 1)).rejects.toThrow("invalid or expired");
  await expect(claim(broker, token)).rejects.toThrow("already finished");
});

test("simultaneous claim and reservation have exactly one winner in either dispatch order", async () => {
  const { broker, environment } = fixture();
  for (const reserveFirst of [false, true]) {
    const token = await broker.registerHandoff(environment, { allowBrowserReply: true });
    const dispatch = (broker as any).dispatch.bind(broker);
    const acquire = () => dispatch({ method: "claim", token, protocol: HANDOFF_V1, activityId: "activity_race_fixture_123456789" });
    const reserve = () => dispatch({ method: "owner_text_continuation_reserve", token, revision: 0, attempt: 1 });
    // Both requests are outstanding before either result is observed, with deterministic order.
    const calls = reserveFirst ? [reserve(), acquire()] : [acquire(), reserve()];
    const results = await Promise.allSettled(calls);
    if (reserveFirst) {
      expect(results[0]).toMatchObject({ status: "fulfilled", value: { state: "reserved" } });
      expect(results[1]).toMatchObject({ status: "rejected" });
      expect(broker.beginCompletionFence(token)).toEqual({ state: "ready", revision: 0 });
    } else {
      expect(results[0]).toMatchObject({ status: "fulfilled", value: { activityId: "activity_race_fixture_123456789" } });
      expect(results[1]).toEqual({ status: "fulfilled", value: { state: "busy" } });
      expect(broker.beginCompletionFence(token)).toMatchObject({ state: "activity_in_flight", activities: 1 });
    }
    broker.revoke(token);
  }
});

test.each([false, true])("accepted batch (sealed=%s) cannot be discarded to enable a continuation", async sealOnSubmit => {
  const { broker, owner, environment } = fixture();
  const token = await broker.registerHandoff(environment, { allowBrowserReply: true });
  const held = await claim(broker, token);
  await callTurnBroker(broker.socketPath, { method: "handoff_submit", bindingId: held.bindingId,
    activityId: held.activityId, protocol: HANDOFF_V1, submissionId: "original", calls: [call], sealOnSubmit });
  await complete(broker, token, held.activityId);
  expect(await owner.reserveTextContinuation(token, 2, 1)).toEqual({ state: "denied", reason: sealOnSubmit ? "terminal" : "pending_batch" });
  expect(broker.beginCompletionFence(token)).toMatchObject(sealOnSubmit
    ? { state: "ready", awaitingToolResults: true } : { state: "awaiting_intent" });
});

test("Zero Risk and explicit required tool choices reject reservation without losing original tool capability", async () => {
  const { broker, owner, environment } = fixture();
  for (const policy of [{ toolChoice: "required" as const },
    { toolChoice: { type: "function" as const, name: toolIdentityKey(undefined, "read_fixture") } },
    { toolChoice: { type: "allowed_tools" as const, mode: "required" as const, allowedTools: [toolIdentityKey(undefined, "read_fixture")] } }]) {
    const token = await broker.registerHandoff(environment, { allowBrowserReply: true, policy });
    expect(await owner.reserveTextContinuation(token, 0, 1)).toEqual({ state: "denied", reason: "tool_required" });
    const held = await claim(broker, token);
    expect(held.environment).toEqual(environment);
    await expect(callTurnBroker(broker.socketPath, { method: "handoff_submit", bindingId: held.bindingId,
      activityId: held.activityId, protocol: HANDOFF_V1, submissionId: "required", calls: [call], sealOnSubmit: true })).resolves.toMatchObject({ sealed: true });
    await complete(broker, token, held.activityId);
  }
  const nonce = "fixture-surface-nonce-0123456789";
  const manual = await broker.registerHandoff(environment, { surfaceNonce: nonce });
  expect(await owner.reserveTextContinuation(manual, 0, 1)).toEqual({ state: "denied", reason: "manual" });
  await broker.confirmSafeTurnSent(manual, nonce);
  broker.startSafeTurn(manual);
  expect(await owner.reserveTextContinuation(manual, 0, 1)).toEqual({ state: "denied", reason: "manual" });
  await expect(callTurnBroker(broker.socketPath, { method: "claim", token: manual, contract: "safe", protocol: HANDOFF_V1 })).resolves.toHaveProperty("bindingId");
});

test("a locked owner cannot borrow another owner's reservation or disable its tools", async () => {
  const { broker, owner, environment } = fixture();
  const a = await broker.registerHandoff(environment, { allowBrowserReply: true });
  const b = await broker.registerHandoff(environment, { allowBrowserReply: true });
  const first = reserved(await owner.reserveTextContinuation(a, 0, 1));
  const held = await claim(broker, b);
  expect(held.environment).toEqual(environment);
  await complete(broker, b, held.activityId);
  const second = reserved(await owner.reserveTextContinuation(b, 2, 1));
  await expect(owner.commitCompletionFence(b, 2, "wrong owner", first.reservationId)).rejects.toThrow("current owner reservation");
  await owner.revoke(a);
  expect(await owner.reserveTextContinuation(b, 2, 1)).toEqual(second);
  expect(await owner.commitCompletionFence(b, 2, "independent answer", second.reservationId)).toMatchObject({ state: "committed" });
});

test("late activity cleanup preserves its tombstone and the continuation lock, requiring a fresh revision", async () => {
  const { broker, owner, environment } = fixture();
  const token = await broker.registerHandoff(environment, { allowBrowserReply: true });
  const first = reserved(await owner.reserveTextContinuation(token, 0, 1));
  await complete(broker, token, "activity_ambiguous_claim_123456789");
  expect(await owner.reserveTextContinuation(token, 0, 1)).toEqual(first);
  expect(await owner.reserveTextContinuation(token, 0, 2)).toEqual({ state: "revision_changed" });
  expect(await owner.commitCompletionFence(token, 0, "stale", first.reservationId)).toMatchObject({ state: "revision_changed" });
  await expect(claim(broker, token)).rejects.toThrow("blocked during text continuation");
  expect(await owner.reserveTextContinuation(token, 1, 2)).toMatchObject({ state: "reserved", revision: 1, attempt: 2 });
});

test("remote owner commits >5M aggregate text once, with exact idempotent replay and no diagnostic body", async () => {
  const { broker, owner, environment } = fixture();
  const token = await broker.registerHandoff(environment, { allowBrowserReply: true });
  const lock = reserved(await owner.reserveTextContinuation(token, 0, 1));
  const text = "PRIVATE_AGGREGATE_\r\n" + "汉🙂\n".repeat(1_250_001) + "\u0000  ";
  expect(text.length).toBeGreaterThan(5_000_000);
  const logs: string[] = [];
  const logger = spyOn(console, "error").mockImplementation(line => { logs.push(String(line)); });
  try {
    expect(await owner.commitCompletionFence(token, 0, text, lock.reservationId)).toMatchObject({ state: "committed" });
    expect(await owner.commitCompletionFence(token, 0, text, lock.reservationId)).toMatchObject({ state: "committed" });
    expect(logs.filter(line => parseDiagnosticLine(line)?.event === "tool.completion_committed")).toHaveLength(1);
    expect(logs.filter(line => parseDiagnosticLine(line)?.event === "tool.browser_reply_observed")).toHaveLength(1);
    expect(await owner.deliverHandoff(token)).toEqual({ terminal: { kind: "final", answer: text }, requests: [] });
    expect(logs.join("\n")).not.toContain("PRIVATE_AGGREGATE_");
  } finally { logger.mockRestore(); }
}, 20_000);

test("broker retains its 67,108,864-character whole-frame request and response resource limits", () => {
  const { broker } = fixture();
  const oversized = "x".repeat(67_108_865);
  class SocketFixture extends EventEmitter {
    output = "";
    setEncoding() {}
    end(line: string) { this.output = line; }
  }
  for (const suffix of ["", "\n"]) {
    const socket = new SocketFixture();
    (broker as any).handleSocket(socket);
    socket.emit("data", oversized + suffix);
    expect(JSON.parse(socket.output)).toMatchObject({ error: "turn broker request exceeds size limit" });
    expect(socket.output.length).toBeLessThan(200);
  }
  const socket = new SocketFixture();
  (broker as any).writeSocketResponse(socket, { id: "fixture", result: oversized });
  expect(JSON.parse(socket.output)).toEqual({ id: "fixture", error: "turn broker response exceeds size limit" });
});

test("older owner protocol refuses continuation without attempting an unsupported mutation", async () => {
  const { broker } = fixture();
  const methods: string[] = [];
  const server = createServer(socket => {
    let buffer = "";
    socket.setEncoding("utf8");
    socket.on("data", chunk => {
      buffer += chunk;
      if (!buffer.includes("\n")) return;
      const request = JSON.parse(buffer);
      methods.push(request.method);
      socket.end(JSON.stringify({ id: request.id, result: { browserReplyFence: true } }) + "\n");
    });
  });
  // The legacy fixture listens directly, bypassing TurnBroker's directory creation.
  if (process.platform !== "win32") mkdirSync(dirname(broker.socketPath), { recursive: true, mode: 0o700 });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(broker.socketPath, resolve);
  });
  try {
    expect(await new RemoteTurnBroker(broker.socketPath).reserveTextContinuation("fixture", 0, 1))
      .toEqual({ state: "denied", reason: "unsupported" });
    expect(methods).toEqual(["owner_status"]);
  } finally { await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())); }
});

test("reservation wire validation rejects malformed states, ids, counts and extra data", () => {
  const good = { state: "reserved", reservationId: "continuation_" + "a".repeat(48), revision: 0, attempt: 1 };
  expect(isTextContinuationReservation(good)).toBe(true);
  for (const bad of [null, [], { state: "reserved" }, { ...good, attempt: 0 }, { ...good, attempt: "1" },
    { ...good, revision: -1 }, { ...good, revision: 0.5 }, { ...good, reservationId: "other" }, { ...good, token: "private" },
    { state: "busy", revision: 0 }, { state: "denied", reason: "anything" }, { state: "revision_changed", reason: "anything" }]) {
    expect(isTextContinuationReservation(bad)).toBe(false);
  }
});
