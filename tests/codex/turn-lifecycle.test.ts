import { expect, test } from "bun:test";
import { appendFileSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NativeTurnLifecycleReader } from "../../src/codex/turn-lifecycle";

const child = "01a204ee-6464-73a2-bf6d-0841dfe2f8a3";
const parent = "01a204ed-4b29-7501-a916-3ad61d292cec";
const turn = "01a204ee-6529-7e50-a7f7-4c690668828a";
const line = (value: unknown) => JSON.stringify(value) + "\n";
function fixture(run: (value: { home: string; file: string; open: () => NativeTurnLifecycleReader }) => void) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "web2harness-lifecycle-")));
  const directory = join(home, "sessions", "2026", "11", "23");
  mkdirSync(directory, { recursive: true });
  const file = join(directory, `rollout-2026-11-23T04-24-22-${child}.jsonl`);
  writeFileSync(file, line({ type: "session_meta", payload: { id: child, source: { subagent: { thread_spawn: { parent_thread_id: parent } } } } }));
  const readers: NativeTurnLifecycleReader[] = [];
  try {
    run({ home, file, open: () => {
      const reader = new NativeTurnLifecycleReader({ codexHome: home, rolloutPath: file, threadId: child, turnId: turn, parentThreadId: parent });
      readers.push(reader); return reader;
    } });
  } finally {
    for (const reader of readers) reader.close();
    expect(realpathSync(home)).toBe(home);
    rmSync(home, { recursive: true, force: true });
  }
}
const event = (type: string, turnId = turn) => ({ type: "event_msg", payload: { type, turn_id: turnId } });

for (const [type, kind] of [["turn_aborted", "aborted"], ["task_complete", "completed"]] as const) {
  test(`native lifecycle observes the exact ${type}, not quoted or foreign events`, () => fixture(({ file, open }) => {
    const reader = open(); expect(reader.poll()).toBeUndefined();
    appendFileSync(file, line({ type: "response_item", payload: { text: line(event(type)) } })
      + line(event(type, parent)) + line(event("task_started")));
    expect(reader.poll()).toBeUndefined();
    appendFileSync(file, line(event(type)));
    expect(reader.poll()).toEqual({ threadId: child, turnId: turn, kind });
    expect(reader.poll()?.kind).toBe(kind);
  }));
}

test("native task_complete with an error is terminal evidence, not task success", () => fixture(({ file, open }) => {
  const reader = open(); reader.poll();
  appendFileSync(file, line({ type: "event_msg", payload: { type: "error", message: "Fixture model unavailable" } }));
  expect(reader.poll()).toBeUndefined(); // An error alone does not identify a terminal turn.
  appendFileSync(file, line({ type: "event_msg", payload: {
    type: "task_complete", turn_id: turn, last_agent_message: null, error: "Fixture model unavailable",
  } }));
  expect(reader.poll()).toEqual({ threadId: child, turnId: turn, kind: "completed" });
}));

test("native lifecycle does not interpret partial UTF-8/JSONL or an idle file as termination", () => fixture(({ file, open }) => {
  const reader = open(); reader.poll();
  const bytes = Buffer.from(line({ ...event("turn_aborted"), note: "中断" }));
  const split = bytes.indexOf(Buffer.from("中")) + 1;
  appendFileSync(file, bytes.subarray(0, split)); expect(reader.poll()).toBeUndefined();
  appendFileSync(file, bytes.subarray(split, bytes.length - 1)); expect(reader.poll()).toBeUndefined();
  expect(reader.poll()).toBeUndefined();
  appendFileSync(file, "\n"); expect(reader.poll()?.kind).toBe("aborted");
}));

test("native lifecycle binds its session metadata and parent, not just a filename", () => fixture(({ file, open }) => {
  writeFileSync(file, line({ type: "session_meta", payload: { id: child, source: { subagent: { thread_spawn: { parent_thread_id: child } } } } }) + line(event("turn_aborted")));
  expect(open).toThrow("does not prove");
}));

test("native lifecycle rejects a file outside its configured sessions directory", () => fixture(({ home, file }) => {
  const outside = join(home, "outside", file.split(/[\\/]/).at(-1)!); mkdirSync(join(home, "outside"));
  writeFileSync(outside, "not authority");
  expect(() => new NativeTurnLifecycleReader({ codexHome: home, rolloutPath: outside, threadId: child, turnId: turn, parentThreadId: parent })).toThrow("escapes");
}));

test("native lifecycle rejects truncation and does not treat replacement content as a cancellation", () => fixture(({ file, open }) => {
  const reader = open(); reader.poll(); truncateSync(file, 0);
  expect(() => reader.poll()).toThrow("replaced or truncated");
}));

test("native lifecycle rejects an inode replacement even with an identical header", () => fixture(({ file, open }) => {
  const reader = open(); reader.poll(); renameSync(file, file + ".owned-old"); writeFileSync(file, line(event("turn_aborted")));
  expect(() => reader.poll()).toThrow("replaced or truncated");
}));

test("native lifecycle starts at a bounded tail without parsing a clipped record", () => fixture(({ file, open }) => {
  appendFileSync(file, line({ type: "response_item", payload: { text: "x".repeat(128 * 1024) } }) + line(event("turn_aborted")));
  const reader = open(); expect(reader.poll()?.kind).toBe("aborted");
}));

test("native lifecycle preserves the first complete line at the exact tail boundary", () => fixture(({ file, open }) => {
  const terminal = line(event("turn_aborted"));
  const suffix = line({ type: "response_item", payload: "" });
  const padding = 64 * 1024 - Buffer.byteLength(terminal) - Buffer.byteLength(suffix);
  appendFileSync(file, terminal + line({ type: "response_item", payload: "x".repeat(padding) }));
  const reader = open(); expect(reader.poll()?.kind).toBe("aborted");
}));

test("native lifecycle retains exact bigint filesystem identity on every platform", () => fixture(({ file, open }) => {
  const reader = open(), stat = lstatSync(file, { bigint: true });
  const identity = (reader as unknown as { fileIdentity: { dev: bigint; ino: bigint } }).fileIdentity;
  expect(identity).toEqual({ dev: stat.dev, ino: stat.ino });
}));

test("native lifecycle closes idempotently and cannot observe after close", () => fixture(({ open }) => {
  const reader = open(); reader.close(); reader.close(); expect(() => reader.poll()).toThrow("closed");
}));
