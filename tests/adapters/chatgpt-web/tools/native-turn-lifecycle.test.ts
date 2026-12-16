import { expect, test } from "bun:test";
import { NativeSubagentLifecycle } from "../../../../src/adapters/chatgpt-web/tools/native-turn-lifecycle";
import type { NativeTurnTerminal } from "../../../../src/codex/turn-lifecycle";
const terminal: NativeTurnTerminal = { threadId: "child-a", turnId: "turn-a", kind: "aborted" };
const tick = async () => { for (let n = 0; n < 8; n++) await Promise.resolve(); };
function watch(overrides: Record<string, unknown> = {}) {
  return { namespace: "dev-home", threadId: "child-a", turnId: "turn-a", parentThreadId: "parent-a",
    reader: { poll: (): NativeTurnTerminal | undefined => terminal, close() {} },
    hasScope: () => true, prepare: () => async () => {}, ...overrides };
}

test("native observation retires only its exact registered scope and closes its reader", async () => {
  const failures: string[] = []; let prepared = 0, released = 0, closed = 0;
  const observer = new NativeSubagentLifecycle(stage => failures.push(stage));
  try {
    observer.watch(watch({ reader: { poll: () => terminal, close: () => closed++ }, prepare: (value: NativeTurnTerminal) => {
      expect(value).toEqual(terminal); prepared++; return async () => { released++; };
    } }));
    await tick(); expect(prepared).toBe(1); expect(released).toBe(1); expect(closed).toBe(1);
    expect(observer.has("dev-home", "child-a", "turn-a")).toBe(false); expect(failures).toEqual([]);
  } finally { observer.close(); }
});

test("failed native cleanup keeps its exact intent and capacity; timer polls do not retry work", async () => {
  let attempts = 0, prepared = 0, closed = 0;
  const failures: string[] = [], observer = new NativeSubagentLifecycle(stage => failures.push(stage), 1);
  try {
    observer.watch(watch({ prepare: () => { prepared++; return async () => { attempts++; if (attempts === 1) throw new Error("offline"); }; } }));
    await tick(); observer.poll(); observer.poll(); expect(attempts).toBe(1);
    expect(() => observer.watch(watch({ threadId: "another-child", reader: { poll: () => undefined, close: () => closed++ } })))
      .toThrow("capacity is full");
    expect(closed).toBe(1);
    await observer.beforeAdmission("foreign-home", "child-a");
    await observer.beforeAdmission("dev-home", "another-child"); expect(attempts).toBe(1);
    await observer.beforeAdmission("dev-home", "child-a");
    expect(prepared).toBe(1); expect(attempts).toBe(2); expect(failures).toEqual(["cleanup"]);
    expect(observer.has("dev-home", "child-a", "turn-a")).toBe(false);
  } finally { observer.close(); }
});

test("concurrent admissions await one physical cleanup", async () => {
  let release!: () => void, calls = 0;
  const pending = new Promise<void>(resolve => { release = resolve; });
  const observer = new NativeSubagentLifecycle(() => {});
  try {
    observer.watch(watch({ prepare: () => () => { calls++; return pending; } }));
    const first = observer.beforeAdmission("dev-home", "child-a"), second = observer.beforeAdmission("dev-home", "child-a");
    await tick(); expect(calls).toBe(1); release(); await Promise.all([first, second]); expect(calls).toBe(1);
  } finally { observer.close(); }
});

test("temporarily busy rollout is observed again on the next poll without repeating cleanup", async () => {
  let reads = 0, prepared = 0, released = 0;
  const failures: string[] = [], observer = new NativeSubagentLifecycle(stage => failures.push(stage));
  try {
    observer.watch(watch({ reader: { poll() {
      if (++reads === 1) throw Object.assign(new Error("busy"), { code: "EBUSY" });
      return terminal;
    }, close() {} }, prepare: () => { prepared++; return async () => { released++; }; } }));
    expect(reads).toBe(1);
    observer.poll(); observer.poll(); await tick();
    expect([reads, prepared, released]).toEqual([2, 1, 1]);
    expect(failures).toEqual(["observation"]);
  } finally { observer.close(); }
});

test("observation stops on persistent IO failure, vanished scope or a foreign terminal", () => {
  for (const situation of ["busy", "vanished", "foreign", "malformed"]) {
    let reads = 0, alive = true, prepared = 0;
    const failures: string[] = [], observer = new NativeSubagentLifecycle(stage => failures.push(stage));
    try {
      observer.watch(watch({ hasScope: () => alive, reader: { poll() {
        reads++;
        if (situation === "foreign") return { ...terminal, threadId: "other" };
        if (situation === "malformed") throw new SyntaxError("invalid record");
        throw Object.assign(new Error("busy"), { code: "EAGAIN" });
      }, close() {} }, prepare: () => { prepared++; return async () => {}; } }));
      if (situation === "vanished") alive = false;
      for (let i = 0; i < 10; i++) observer.poll();
      expect(reads).toBe(situation === "busy" ? 3 : 1);
      expect(prepared).toBe(0);
      expect(failures).toEqual(["observation"]);
      expect(observer.has("dev-home", "child-a", "turn-a")).toBe(alive);
    } finally { observer.close(); }
  }
});

test("foreign terminal identity and malformed observation cannot authorize cancellation", async () => {
  for (const poll of [() => ({ ...terminal, turnId: "foreign-turn" }), () => { throw new Error("untrusted raw contents"); }]) {
    let prepared = 0; const failures: string[] = [], observer = new NativeSubagentLifecycle(stage => failures.push(stage));
    try {
      observer.watch(watch({ reader: { poll, close() {} }, prepare: () => { prepared++; return async () => {}; } }));
      observer.poll(); await tick(); expect(prepared).toBe(0); expect(failures).toEqual(["observation"]);
    } finally { observer.close(); }
  }
});

test("a vanished scope stops read-only observation but not an already captured cleanup", async () => {
  let closed = 0, alive = true;
  const observer = new NativeSubagentLifecycle(() => {});
  try {
    observer.watch(watch({ hasScope: () => alive, reader: { poll: () => undefined, close: () => closed++ } }));
    alive = false; observer.poll(); expect(closed).toBe(1); expect(observer.has("dev-home", "child-a", "turn-a")).toBe(false);
  } finally { observer.close(); }
});

test("home and parent bindings cannot be silently changed", () => {
  let closed = 0;
  const observer = new NativeSubagentLifecycle(() => {});
  try {
    observer.watch(watch({ reader: { poll: () => undefined, close() {} } }));
    observer.watch(watch({ namespace: "other-dev-home", reader: { poll: () => undefined, close() {} } }));
    expect(observer.has("other-dev-home", "child-a", "turn-a")).toBe(true);
    expect(() => observer.watch(watch({ parentThreadId: "foreign-parent", reader: { poll: () => undefined, close: () => closed++ } })))
      .toThrow("parent identity changed"); expect(closed).toBe(1);
  } finally { observer.close(); observer.close(); }
});

test("scope and diagnostic failures stay local to observation", () => {
  let reports = 0;
  const observer = new NativeSubagentLifecycle(() => { reports++; throw new Error("diagnostic unavailable"); });
  try {
    expect(() => observer.watch(watch({ hasScope: () => { throw new Error("scope unavailable"); } }))).not.toThrow();
    expect(() => observer.poll()).not.toThrow();
    expect(reports).toBe(1);
  } finally { observer.close(); }
});

test("reader close failure cannot create an unhandled cleanup rejection", async () => {
  let releases = 0, closes = 0;
  const failures: string[] = [], observer = new NativeSubagentLifecycle(stage => failures.push(stage));
  try {
    observer.watch(watch({ reader: { poll: () => terminal, close() { closes++; throw new Error("reader close failed"); } },
      prepare: () => async () => { releases++; } }));
    await tick(); expect(releases).toBe(1); expect(closes).toBe(1);
    expect(observer.has("dev-home", "child-a", "turn-a")).toBe(false);
    expect(failures).toEqual(["reader_close"]);
  } finally {
    // The reader is a fake with no descriptor. Preserve the failing assertions without adding a second teardown error.
    try { observer.close(); } catch { /* Before-fix fixture only. */ }
  }
});
