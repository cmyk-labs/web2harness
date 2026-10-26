import { expect, test } from "bun:test";
import { NativeToolCorrections } from "../../../../src/adapters/chatgpt-web/tools/native-tool-corrections";

const issues = [{ callIndex: null, problem: "Invalid fixture call" }];
test("activity on a new correction prunes abandoned tasks without looking them up", () => {
  const cache = new NativeToolCorrections(100);
  cache.record("abandoned", "fixture", issues, 0);
  cache.record("current", "fixture", issues, 100);
  expect(cache.size).toBe(1); expect(cache.peek("current", 100)).toContain("Invalid fixture call");
  cache.peek("missing", 200); expect(cache.size).toBe(0);
});

test("correction hints are bounded by count and bytes, without truncating the transport contract", () => {
  const cache = new NativeToolCorrections(100, 2, 2000);
  for (const key of ["a", "b", "c"]) cache.record(key, "fixture", issues, 0);
  expect(cache.size).toBe(2); expect(cache.peek("a", 0)).toBeUndefined();
  expect(cache.peek("c", 0)).toEndWith("</codex_tool_call_correction>");
  cache.record("c", "fixture", [{ callIndex: null, problem: "x".repeat(2001) }], 1);
  expect(cache.peek("c", 1)).toBeUndefined(); expect(cache.size).toBe(1);
  cache.clear("b"); expect(cache.size).toBe(0);
});
