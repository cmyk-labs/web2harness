import { expect, test } from "bun:test";
import { NativeToolCorrections } from "../../../../src/adapters/chatgpt-web/tools/native-tool-corrections";
import { parseNativeToolCallReply } from "../../../../src/adapters/chatgpt-web/tools/native-tool-call-block";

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

test("a rejected mixed batch keeps call positions and deduplicates current identity guidance for its retry only", () => {
  const tools = [{ name: "exec", namespace: "functions", description: "Native Code Mode", freeform: true,
    parameters: { type: "object", properties: { input: { type: "string" } }, required: ["input"] } }];
  const answer = '```codex_tool_calls\n' + JSON.stringify({ calls: [
    { name: "unknown_one", arguments: {} },
    { name: "exec", namespace: "functions", type: "custom_tool_call", input: "text(ALL_TOOLS);" },
    { name: "unknown_two", arguments: {} },
    { name: "unknown_three", arguments: {} },
  ] }) + '\n```';
  const parsed = parseNativeToolCallReply(answer, tools);
  expect(parsed.calls).toHaveLength(1);
  expect(parsed.issues.map(issue => issue.callIndex)).toEqual([0, 2, 3]);
  const cache = new NativeToolCorrections();
  cache.record("current-round", answer, parsed.issues);
  const correction = cache.peek("current-round")!;
  expect(correction).toContain("call 1 (unknown_one)");
  expect(correction).toContain("call 3 (unknown_two)");
  expect(correction).toContain("call 4 (unknown_three)");
  expect(correction.match(/Declared Code Mode gateways:/g)).toHaveLength(1);
  expect(correction).toContain("No calls from the rejected block were executed");
  expect(correction).toContain("Re-issue the whole intended batch");
  expect(cache.peek("different-round")).toBeUndefined();
  cache.clear("current-round");
  expect(cache.peek("current-round")).toBeUndefined();
});
