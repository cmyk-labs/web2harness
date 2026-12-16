import { expect, test } from "bun:test";
import { replyRecovery } from "../../../../src/adapters/chatgpt-web/browser/reply-recovery";
import { ChatGptOutputContinuation } from "../../../../src/adapters/chatgpt-web/browser/output-continuation";

test("a new page, previous resync or late cancellation cannot repeat a context send", () => {
  expect(replyRecovery({ kind: "resync", attempted: false, reused: true })).toBe("allow");
  expect(replyRecovery({ kind: "resync", attempted: false, reused: false })).toBe("stop");
  expect(replyRecovery({ kind: "resync", attempted: true })).toBe("stop");
  expect(() => replyRecovery({ kind: "resync", attempted: false }, AbortSignal.abort())).toThrow();
});

test("only compaction can repair an empty continuation and cannot chain corrections", () => {
  const state = { kind: "correction", observingSource: true, correcting: false, permitted: true, continuing: true } as const;
  expect(replyRecovery({ ...state, compaction: false })).toBe("stop");
  expect(replyRecovery({ ...state, compaction: true })).toBe("allow");
  expect(replyRecovery({ ...state, compaction: true, correcting: true })).toBe("stop");
});

test("continuations cannot renew an expired parent or proceed after cancellation or a repeated segment", () => {
  const segments = new ChatGptOutputContinuation();
  segments.retain("first", "prefix");
  const state = { kind: "continuation", segments, brokerCompaction: false } as const;
  expect(replyRecovery(state)).toBe("allow");
  expect(replyRecovery({ ...state, deadline: 0 })).toBe("expired");
  expect(() => replyRecovery(state, AbortSignal.abort())).toThrow();
  segments.begin();
  segments.retain("second", "prefix");
  expect(replyRecovery(state)).toBe("stop");
});
