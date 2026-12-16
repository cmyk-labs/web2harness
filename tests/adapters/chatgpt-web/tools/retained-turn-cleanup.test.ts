import { expect, test } from "bun:test";
import { ChatGptTurnSessions, ChatGptTraceFeed, ChatGptTextFeed } from "../../../../src/adapters/chatgpt-web/tools/turn-execution";

const { releaseRetainedConversation } = require("../../../../launcher/electron/runtime/retained-turn-release.cjs");

function fixture(maxEntries = 256) {
  const sessions = new ChatGptTurnSessions(30 * 60_000, maxEntries);
  const host = {
    turnTabs: new Map<string, { id: string; traceId: string; status: string; conversationKey: string; awaitingToolResults: boolean }>(),
    removeTurnTab(tab: { id: string }, abort: boolean) { expect(abort).toBe(false); this.turnTabs.delete(tab.id); },
    logger: { info() {} },
  };
  function runtime(traceId: string, key: string, physicalSettlement = Promise.resolve()) {
    return {
      mode: "read-only" as const, browser: Promise.resolve("native tool calls"), physicalSettlement,
      conversationKey: key, trace: new ChatGptTraceFeed(), text: new ChatGptTextFeed(), cancel() {},
      releaseRetainedTurn: async () => { releaseRetainedConversation(host, key, traceId); },
    };
  }
  async function retained(id: string, owner: string, key: string) {
    host.turnTabs.set(id, { id, traceId: id, conversationKey: key, status: "ready", awaitingToolResults: true });
    const session = sessions.getOrCreate(id, () => runtime(id, key), id, owner, "native-turn", owner);
    await session.browserOutcome;
    await session.physicalSettlement;
    return session;
  }
  return { sessions, host, runtime, retained };
}

test("compaction retires request-keyed tool pages while keeping native replay and other threads intact", async () => {
  const { sessions, host, retained, runtime } = fixture();
  const old = await retained("round-hash-old", "thread-a", "a".repeat(64));
  await retained("other-thread", "thread-b", "b".repeat(64));
  // Same history, next tool-result request: the retained page must remain protected.
  await sessions.getOrCreateAfterOwnerRetirement("same-history", "thread-a", () => runtime("same-history", "a".repeat(64)),
    "same-history", undefined, "native-turn", "thread-a", undefined, { key: "a".repeat(64) });
  expect(host.turnTabs.get("round-hash-old")?.awaitingToolResults).toBe(true);
  const compact = await sessions.getOrCreateAfterOwnerRetirement("compaction-hash", "thread-a", () => ({
    ...runtime("compaction-hash", "unused"), conversationKey: undefined,
  }), "compaction-hash", undefined, "native-turn", "thread-a", undefined, {});
  await compact.physicalSettlement;
  expect(host.turnTabs.has("round-hash-old")).toBe(false);
  expect(host.turnTabs.get("other-thread")?.awaitingToolResults).toBe(true);
  expect(sessions.find("round-hash-old")).toBe(old);
  expect(old.settledOutcome()).toEqual({ type: "final", answer: "native tool calls" });
  expect(old.conversationKey()).toBeUndefined();
});

test("revised history retires the old epoch but late cancellation cannot close its newer owner", async () => {
  const { sessions, host, retained, runtime } = fixture();
  const key = "a".repeat(64);
  await retained("old-request", "thread-a", key);
  // The same physical page has since been handed to another native turn.
  host.turnTabs.get("old-request")!.traceId = "new-request";
  await sessions.cancelNativeTurn("thread-a", "native-turn", new Error("interrupted")).settlement;
  expect(host.turnTabs.get("old-request")?.traceId).toBe("new-request");
  expect(host.turnTabs.get("old-request")?.awaitingToolResults).toBe(true);
  // A new conversation epoch releases only pages that still belong to its old responses.
  await retained("other-old", "thread-c", "c".repeat(64));
  await sessions.getOrCreateAfterOwnerRetirement("revised", "thread-c", () => runtime("revised", "d".repeat(64)),
    "revised", undefined, "new-turn", "thread-c", undefined, { key: "d".repeat(64) });
  expect(host.turnTabs.has("other-old")).toBe(false);
  expect(host.turnTabs.has("old-request")).toBe(true);
});

test("exact native cancellation releases a settled tool page only after physical helper cleanup", async () => {
  const { sessions, host, runtime } = fixture();
  let settle!: () => void;
  const physical = new Promise<void>(resolve => { settle = resolve; });
  const key = "a".repeat(64);
  host.turnTabs.set("cancelled", { id: "cancelled", traceId: "cancelled", conversationKey: key, status: "ready", awaitingToolResults: true });
  const session = sessions.getOrCreate("request-hash", () => runtime("cancelled", key, physical),
    "cancelled", "thread-a", "turn-a", "thread-a");
  await session.browserOutcome;
  const cancel = sessions.cancelNativeTurn("thread-a", "turn-a", new Error("interrupted"));
  expect(cancel.cancelled).toBe(1);
  expect(host.turnTabs.has("cancelled")).toBe(true);
  settle();
  await cancel.settlement;
  expect(host.turnTabs.has("cancelled")).toBe(false);
});

test("a release failure stays observable and a later admission retries physical cleanup", async () => {
  const { sessions, host, retained, runtime } = fixture();
  const old = await retained("old-request", "thread-a", "a".repeat(64));
  const release = old.runtime.releaseRetainedTurn!;
  old.runtime.releaseRetainedTurn = async () => { throw new Error("release channel failed"); };
  const next = () => sessions.getOrCreateAfterOwnerRetirement("new-request", "thread-a",
    () => runtime("new-request", "b".repeat(64)), "new-request", undefined, "next-turn", "thread-a", undefined, { key: "b".repeat(64) });
  await expect(next()).rejects.toThrow("release channel failed");
  expect(host.turnTabs.has("old-request")).toBe(true);
  expect(sessions.find("new-request")).toBeUndefined();
  old.runtime.releaseRetainedTurn = release;
  await next();
  expect(host.turnTabs.has("old-request")).toBe(false);
});

test("failed full conversation retirement blocks only its owner and retries cleanup without replaying work", async () => {
  const { sessions, host, retained, runtime } = fixture();
  const key = "a".repeat(64), old = await retained("old-request", "thread-a", key);
  let releases = 0, healthy = false, starts = 0;
  old.runtime.releaseRetainedConversation = async () => {
    releases++;
    if (!healthy) throw new Error("full release channel failed");
    releaseRetainedConversation(host, key);
  };
  await expect(sessions.retireConversationAndWait(key)).rejects.toThrow("full release channel failed");
  expect(sessions.find("old-request")).toBeUndefined();
  expect(host.turnTabs.has("old-request")).toBe(true);
  const unrelated = await sessions.getOrCreateAfterOwnerRetirement("other", "thread-b",
    () => runtime("other", "c".repeat(64)), "other", undefined, "turn-b", "thread-b");
  await unrelated.physicalSettlement;
  const next = () => sessions.getOrCreateAfterOwnerRetirement("next", "thread-a", () => {
    starts++;
    return runtime("next", "b".repeat(64));
  }, "next", undefined, "next-turn", "thread-a", undefined, { key: "b".repeat(64) });
  await expect(next()).rejects.toThrow("full release channel failed");
  expect(starts).toBe(0);
  expect(releases).toBe(2);
  healthy = true;
  await next();
  expect(starts).toBe(1);
  expect(releases).toBe(3);
  expect(host.turnTabs.has("old-request")).toBe(false);
});

test("concurrent full-release retries share physical cleanup even when one observer aborts", async () => {
  const { sessions, host, retained } = fixture();
  const key = "a".repeat(64), old = await retained("old-request", "thread-a", key);
  let releases = 0;
  old.runtime.releaseRetainedConversation = async () => { releases++; throw new Error("offline"); };
  await expect(sessions.retireConversationAndWait(key)).rejects.toThrow("offline");
  const earlyAbort = new AbortController();
  earlyAbort.abort();
  await expect(sessions.waitForConversationRetirement(key, earlyAbort.signal)).rejects.toThrow(/aborted/i);
  expect(releases).toBe(1);
  let settle!: () => void, started!: () => void;
  const gate = new Promise<void>(resolve => { settle = resolve; });
  const ready = new Promise<void>(resolve => { started = resolve; });
  old.runtime.releaseRetainedConversation = async () => { releases++; started(); await gate; releaseRetainedConversation(host, key); };
  const abort = new AbortController();
  const first = sessions.waitForConversationRetirement(key);
  const second = sessions.retireConversationAndWait(key);
  const observer = sessions.waitForConversationRetirement(key, abort.signal);
  await ready;
  expect(releases).toBe(2);
  abort.abort();
  await expect(observer).rejects.toThrow(/aborted/i);
  expect(host.turnTabs.has("old-request")).toBe(true);
  settle();
  await Promise.all([first, second]);
  expect(host.turnTabs.has("old-request")).toBe(false);
  await sessions.waitForConversationRetirement(key);
  expect(releases).toBe(2);
});

test("failed full-release intent consumes registry capacity until its owned cleanup succeeds", async () => {
  const { sessions, host, retained, runtime } = fixture(1);
  const key = "a".repeat(64), old = await retained("old-request", "thread-a", key);
  old.runtime.releaseRetainedConversation = async () => { throw new Error("offline"); };
  await expect(sessions.retireConversationAndWait(key)).rejects.toThrow("offline");
  expect(() => sessions.getOrCreate("unrelated", () => runtime("unrelated", "b".repeat(64))))
    .toThrow("session registry is full");
  old.runtime.releaseRetainedConversation = async () => { releaseRetainedConversation(host, key); };
  await sessions.waitForConversationRetirement(key);
  expect(sessions.getOrCreate("next", () => runtime("next", "b".repeat(64)))).toBeDefined();
});

test("a failed physical close does not discard or re-execute an already committed response", async () => {
  const { sessions, host, retained } = fixture();
  const key = "a".repeat(64), old = await retained("old-request", "thread-a", key);
  let releases = 0, healthy = false;
  old.runtime.releaseRetainedConversation = async () => {
    releases++;
    if (!healthy) throw new Error("offline");
    releaseRetainedConversation(host, key);
  };
  await expect(sessions.retireConversationPreservingFinalResponse(key, old, "committed")).rejects.toThrow("offline");
  const replay = await sessions.getOrCreateAfterOwnerRetirement("committed", "thread-a", () => {
    throw new Error("must not replay browser or tool work");
  });
  expect(replay).toBe(old);
  expect(releases).toBe(1);
  healthy = true;
  await sessions.waitForConversationRetirement(key);
  expect(releases).toBe(2);
  expect(sessions.find("committed")).toBe(old);
  expect(host.turnTabs.has("old-request")).toBe(false);
});

test("native task_complete retires abandoned tool pages without deleting committed journals or healthy finals", async () => {
  const { sessions, host, retained } = fixture();
  const tool = await retained("tool-response", "child-a", "a".repeat(64));
  tool.appendRoundEvent("round", { type: "tool_call_start", id: "call-a", name: "exec_command" });
  const final = await retained("final-response", "child-a", "b".repeat(64));
  host.turnTabs.get("final-response")!.awaitingToolResults = false;
  await retained("foreign-response", "child-b", "c".repeat(64));
  await sessions.prepareNativeTerminalRetirement("child-a", "native-turn", "completed")();
  expect(host.turnTabs.has("tool-response")).toBe(false);
  expect(host.turnTabs.has("final-response")).toBe(true);
  expect(host.turnTabs.has("foreign-response")).toBe(true);
  expect(sessions.find("tool-response")).toBe(tool);
  expect(sessions.find("final-response")).toBe(final);
  expect(sessions.getOrCreate("tool-response", () => { throw new Error("must not re-execute"); })).toBe(tool);
});

test("native cancellation counts replay journals even after their browser pages were released", async () => {
  const { sessions, host, retained } = fixture();
  for (const [id, key] of [["tool-a", "a"], ["tool-b", "b"]]) {
    const session = await retained(id!, "child-a", key!.repeat(64));
    session.appendRoundEvent("round", { type: "tool_call_start", id: `call-${id}`, name: "exec_command" });
  }
  await retained("foreign", "child-b", "c".repeat(64));
  await sessions.prepareNativeTerminalRetirement("child-a", "native-turn", "completed")();
  expect([...host.turnTabs.keys()]).toEqual(["foreign"]);
  expect(sessions.find("tool-a")).toBeDefined();
  expect(sessions.find("tool-b")).toBeDefined();
  const cleanup = sessions.cancelNativeTurn("child-a", "native-turn", new Error("operator teardown"));
  expect(cleanup.cancelled).toBe(2); // Logical records, not two remaining browser pages.
  await cleanup.settlement;
  expect([...host.turnTabs.keys()]).toEqual(["foreign"]);
});

test("native terminal cleanup retains exact retry intent after logical cancellation", async () => {
  const { sessions, host, retained } = fixture();
  const old = await retained("child-response", "child-a", "a".repeat(64));
  const release = old.runtime.releaseRetainedTurn!;
  let calls = 0;
  old.runtime.releaseRetainedTurn = async () => { calls++; if (calls === 1) throw new Error("offline"); await release(); };
  const cleanup = sessions.prepareNativeTerminalRetirement("child-a", "native-turn", "aborted");
  expect(sessions.find("child-response")).toBeUndefined();
  await expect(cleanup()).rejects.toThrow("offline");
  expect(host.turnTabs.has("child-response")).toBe(true);
  await cleanup();
  expect(calls).toBe(2);
  expect(host.turnTabs.has("child-response")).toBe(false);
  expect(sessions.cancelledError("future-trace", { threadId: "child-a", turnId: "native-turn" })).toBeDefined();
});

test("late native completion cannot close a page already transferred to a newer native turn", async () => {
  const { sessions, host, retained } = fixture();
  const old = await retained("child-response", "child-a", "a".repeat(64));
  old.appendRoundEvent("round", { type: "tool_call_start", id: "call-a", name: "exec_command" });
  host.turnTabs.get("child-response")!.traceId = "new-turn-response";
  await sessions.prepareNativeTerminalRetirement("child-a", "native-turn", "completed")();
  expect(host.turnTabs.get("child-response")?.traceId).toBe("new-turn-response");
});
