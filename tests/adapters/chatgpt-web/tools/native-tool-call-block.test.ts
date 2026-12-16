import { describe, expect, test } from "bun:test";
import { createDiagnosticRecord } from "../../../../launcher/shared/diagnostic-event.cjs";
import {
  CODEX_TOOL_CALLS_FENCE,
  formatNativeToolCallCorrection,
  nativeToolCallContractLines,
  nativeToolCallReminderLines,
  parseNativeToolCallReply,
  nativeToolCallIssueDiagnostics,
  splitNativeToolCallBlocks,
} from "../../../../src/adapters/chatgpt-web/tools/native-tool-call-block";
import { buildResponseJSON } from "../../../../src/responses/json";
import { parseRequest } from "../../../../src/responses/parser";
import { chatGptHtmlToMarkdown } from "../../../../src/adapters/chatgpt-web/markdown";
import { toolIdentityKey, type AdapterEvent, type CodexTool } from "../../../../src/types";

const execCommand: CodexTool = {
  name: "exec_command",
  description: "Run a command.",
  parameters: {
    type: "object",
    properties: {
      cmd: { type: "string" },
      workdir: { type: "string" },
      max_output_tokens: { type: "number" },
    },
    required: ["cmd"],
    additionalProperties: false,
  },
};

test("safe validation diagnostics distinguish contract failures without private identities or values", () => {
  const privateTool: CodexTool = { name: "PRIVATE_TOOL", namespace: "PRIVATE_NAMESPACE", description: "private",
    parameters: { type: "object", required: ["PRIVATE_PROPERTY"], properties: { PRIVATE_PROPERTY: { type: "number" } }, additionalProperties: false } };
  const cases: Array<[unknown, string, number | null]> = [
    ["PRIVATE_BAD_JSON", "block_json", null],
    [JSON.stringify({ PRIVATE_FIELD: true }), "block_shape", null],
    [JSON.stringify([null]), "call_shape", 0],
    [JSON.stringify([{ name: "PRIVATE_UNKNOWN", arguments: {} }]), "tool_name", 0],
    [JSON.stringify([{ name: privateTool.name, namespace: "PRIVATE_WRONG_NAMESPACE", arguments: {} }]), "tool_namespace", 0],
    [JSON.stringify([{ name: privateTool.name, namespace: privateTool.namespace, type: "custom_tool_call", input: "PRIVATE_INPUT" }]), "tool_kind", 0],
    [JSON.stringify([{ name: privateTool.name, namespace: privateTool.namespace, arguments: { PRIVATE_PROPERTY: "PRIVATE_VALUE" } }]), "arguments_schema", 0],
    [JSON.stringify([]), "empty_block", null],
  ];
  for (const [body, category, callIndex] of cases) {
    const parsed = parseNativeToolCallReply("```codex_tool_calls\n" + body + "\n```", [privateTool]);
    const safe = nativeToolCallIssueDiagnostics(parsed.issues);
    expect(safe).toMatchObject({ issueCount: 1, omittedIssues: 0, issues: [{ category, callIndex }] });
    expect(JSON.stringify(safe)).not.toContain("PRIVATE");
    if (category === "arguments_schema") expect(safe.issues[0]?.keywords).toEqual([{ code: "type" }]);
  }
  const bounded = nativeToolCallIssueDiagnostics(Array.from({ length: 20 }, (_, callIndex) => ({
    callIndex, category: "arguments_schema", problem: "PRIVATE_ERROR", wireName: "PRIVATE_TOOL",
    schemaKeywords: ["required", "PRIVATE_KEYWORD"],
  })));
  expect(bounded).toMatchObject({ issueCount: 20, omittedIssues: 4 });
  expect(bounded.issues).toHaveLength(16);
  expect(bounded.issues[15]).toEqual({ category: "arguments_schema", callIndex: 15, keywords: [{ code: "required" }] });
  expect(JSON.stringify(bounded)).not.toContain("PRIVATE");
});

test("standard tool identities and catalog fingerprints survive public diagnostic redaction", () => {
  const parsed = parseNativeToolCallReply('```codex_tool_calls\n{"calls":[{"name":"exec_command","namespace":"PRIVATE_WRONG","arguments":{"cmd":"PRIVATE_COMMAND"}}]}\n```',
    [{ ...execCommand, namespace: "functions" }]);
  const safe = nativeToolCallIssueDiagnostics(parsed.issues);
  expect(safe.issues[0]?.identity).toMatchObject({ standardTool: "exec_command", standardNamespace: "functions" });
  expect(safe.issues[0]?.identity?.catalogFingerprint).toMatch(/^[a-f0-9]{64}$/);
  const record = createDiagnosticRecord("warning", "browser.tool_contract", safe);
  expect(JSON.stringify(record.detail)).toContain("exec_command");
  expect(JSON.stringify(record.detail)).toContain(safe.issues[0]!.identity!.catalogFingerprint!);
  expect(JSON.stringify(record)).not.toContain("PRIVATE");
  const forged = createDiagnosticRecord("warning", "browser.tool_contract", { standardTool: "PRIVATE_TOOL", standardNamespace: "PRIVATE_NAMESPACE", catalogFingerprint: "PRIVATE_TEXT" });
  expect(JSON.stringify(forged)).not.toContain("PRIVATE");
});

const applyPatch: CodexTool = {
  name: "apply_patch",
  description: "Apply a patch.",
  parameters: {
    type: "object",
    properties: {
      input: { type: "string", description: "Raw patch body." },
    },
    required: ["input"],
  },
  freeform: true,
};

const toolSearch: CodexTool = {
  name: "tool_search",
  description: "Search deferred tools.",
  parameters: {
    type: "object",
    properties: {
      query: { type: "string" },
      limit: { type: "number" },
    },
    required: ["query"],
  },
  toolSearch: true,
};

const mcpResolve: CodexTool = {
  name: "resolve",
  description: "Resolve docs.",
  parameters: {
    type: "object",
    properties: { query: { type: "string" } },
    required: ["query"],
  },
  namespace: "mcp__context7",
};

const TOOLS = [execCommand, applyPatch, toolSearch, mcpResolve];

function block(body: string): string {
  return "```" + CODEX_TOOL_CALLS_FENCE + "\n" + body + "\n```\n";
}

describe("splitNativeToolCallBlocks", () => {
  test("keeps ordinary fences and text untouched", () => {
    const text = "Here is data:\n```json\n{\"a\":1}\n```\nDone.";
    const split = splitNativeToolCallBlocks(text);
    expect(split.blocks).toHaveLength(0);
    expect(split.unclosed).toBe(false);
    expect(split.visibleText).toBe(text);
  });

  test("extracts one block and strips it from visible text", () => {
    const split = splitNativeToolCallBlocks("Before.\n" + block('{"calls":[]}') + "After.");
    expect(split.blocks).toHaveLength(1);
    expect(split.blocks[0]!.body).toBe('{"calls":[]}');
    expect(split.visibleText).toBe("Before.\nAfter.");
  });

  test("tolerates an info string and indented fences", () => {
    const text = "  ```  codex_tool_calls json\n{}\n  ```";
    const split = splitNativeToolCallBlocks(text);
    expect(split.blocks).toHaveLength(1);
  });

  test("reports an unclosed block", () => {
    const split = splitNativeToolCallBlocks("```codex_tool_calls\n{}");
    expect(split.unclosed).toBe(true);
    expect(split.blocks).toHaveLength(1);
  });

  // P5 live-capture shape: ChatGPT's DOM drops the fence info string, so the browser Markdown
  // extraction yields the marker as a (turndown-escaped) text label plus an anonymous fence.
  test("recognizes the DOM-extracted label shape, escaped or not", () => {
    for (const label of ["codex_tool_calls", "codex\\_tool\\_calls"]) {
      const text = "Intro.\n\n" + label + "\n\n```\n{\"calls\":[]}\n```\n\nOutro.";
      const split = splitNativeToolCallBlocks(text);
      expect(split.blocks).toHaveLength(1);
      expect(split.blocks[0]!.body).toBe('{"calls":[]}');
      expect(split.visibleText.trim()).toBe("Intro.\n\nOutro.");
      expect(split.unclosed).toBe(false);
    }
  });

  test("a detached label without a following fence stays visible text", () => {
    const text = "Use the codex_tool_calls marker as documented.";
    const split = splitNativeToolCallBlocks(text);
    expect(split.blocks).toHaveLength(0);
    expect(split.visibleText).toBe(text);
  });

  test("an escaped info token still opens the block", () => {
    const split = splitNativeToolCallBlocks("```codex\\_tool\\_calls\n{\"calls\":[]}\n```");
    expect(split.blocks).toHaveLength(1);
  });
});

describe("parseNativeToolCallReply", () => {
  test("reply without a block is a plain read-only answer", () => {
    const parsed = parseNativeToolCallReply("Just an answer.", TOOLS);
    expect(parsed.calls).toHaveLength(0);
    expect(parsed.issues).toHaveLength(0);
    expect(parsed.blockCount).toBe(0);
    expect(parsed.visibleText).toBe("Just an answer.");
  });

  test("parses one valid function call with prose preserved", () => {
    const reply = "Checking the directory.\n"
      + block('{"calls":[{"name":"exec_command","arguments":{"cmd":"ls"}}]}')
      + "I will continue after the result.";
    const parsed = parseNativeToolCallReply(reply, TOOLS);
    expect(parsed.issues).toHaveLength(0);
    expect(parsed.calls).toEqual([{
      wireName: toolIdentityKey(undefined, "exec_command"),
      name: "exec_command",
      freeform: false,
      toolSearch: false,
      arguments: { cmd: "ls" },
    }]);
    expect(parsed.visibleText).toBe("Checking the directory.\nI will continue after the result.");
  });

  test("uses explicit original namespaces for MCP tools", () => {
    const parsed = parseNativeToolCallReply(
      block('{"calls":[{"namespace":"mcp__context7","name":"resolve","arguments":{"query":"bun test"}}]}'),
      TOOLS,
    );
    expect(parsed.issues).toHaveLength(0);
    expect(parsed.calls[0]).toMatchObject({
      wireName: toolIdentityKey("mcp__context7", "resolve"),
      name: "resolve",
      namespace: "mcp__context7",
    });
  });

  test("freeform tool call carries input inside arguments", () => {
    const parsed = parseNativeToolCallReply(
      block('{"calls":[{"name":"apply_patch","arguments":{"input":"*** Begin Patch\\n*** End Patch"}}]}'),
      TOOLS,
    );
    expect(parsed.issues).toHaveLength(0);
    expect(parsed.calls[0]).toMatchObject({
      freeform: true,
      arguments: { input: "*** Begin Patch\n*** End Patch" },
    });
  });

  test("preserves exact identities and restores only uniquely declared unmatched bare names", () => {
    const namespaced = { ...execCommand, namespace: "functions" };
    const other = { ...execCommand, namespace: "other" };
    const call = { type: "function_call", name: "exec_command", arguments: { cmd: "echo fixture" } };
    const reply = (value: unknown) => block(JSON.stringify({ calls: [value] }));
    for (const catalog of [[namespaced], [namespaced, other]]) {
      for (const invalid of [{ ...call, namespace: "unknown" }, { ...call, name: "functions.exec_command" },
        { ...call, namespace: null }, { ...call, namespace: "" }, { ...call, namespace: 0 }]) {
        const parsed = parseNativeToolCallReply(reply(invalid), catalog);
        expect(parsed.calls).toEqual([]);
        expect(parsed.issues).toHaveLength(1);
      }
      const missing = parseNativeToolCallReply(reply(call), catalog);
      if (catalog.length === 1) {
        expect(missing.issues).toEqual([]); expect(missing.namespaceCompletions).toBe(1);
        expect(missing.calls[0]).toMatchObject({ namespace: "functions", name: call.name, arguments: call.arguments });
      } else { expect(missing.calls).toEqual([]); expect(missing.issues[0]?.category).toBe("tool_namespace"); }
      const valid = parseNativeToolCallReply(reply({ ...call, namespace: "functions" }), catalog);
      expect(valid.issues).toEqual([]);
      expect(valid.namespaceCompletions).toBe(0);
      expect(valid.calls[0]).toMatchObject({ namespace: "functions", name: "exec_command", arguments: call.arguments });
    }
    const mixed = [execCommand, namespaced, other];
    const global = parseNativeToolCallReply(reply(call), mixed);
    expect(global.issues).toEqual([]); expect(global.namespaceCompletions).toBe(0);
    expect(global.calls[0]?.wireName).toBe(toolIdentityKey(undefined, "exec_command"));
    expect(global.calls[0]?.namespace).toBeUndefined();
    const duplicateGlobal = parseNativeToolCallReply(reply(call), [...mixed, execCommand]);
    expect(duplicateGlobal.calls).toEqual([]); expect(duplicateGlobal.issues[0]?.category).toBe("tool_namespace");
    const invalidGlobalArguments = parseNativeToolCallReply(reply(call), [{ ...execCommand,
      parameters: { type: "object", properties: { globalOnly: { type: "string" } }, required: ["globalOnly"], additionalProperties: false },
    }, namespaced]);
    expect(invalidGlobalArguments.calls).toEqual([]);
    expect(invalidGlobalArguments.issues[0]?.category).toBe("arguments_schema");
    expect(invalidGlobalArguments.namespaceCompletions).toBe(0);
    for (const namespace of ["functions", "other"]) {
      const parsed = parseNativeToolCallReply(reply({ ...call, ...(namespace ? { namespace } : {}) }), mixed);
      expect(parsed.issues).toEqual([]);
      expect(parsed.calls[0]?.wireName).toBe(toolIdentityKey(namespace, "exec_command"));
      expect(parsed.calls[0]?.namespace).toBe(namespace);
    }
  });

  test("namespace restoration preserves raw custom input and still rejects schema, kind, duplicate and stale declarations", () => {
    const custom: CodexTool = { name: "apply_patch", namespace: "functions", description: "patch", freeform: true,
      parameters: { type: "object", properties: { input: { type: "string" } }, required: ["input"], additionalProperties: false } };
    const input = "*** Begin Patch\n*** Add File: fixture.txt\n+中文 \\ literal\n*** End Patch";
    const raw = { type: "custom_tool_call", name: custom.name, input };
    const text = block(JSON.stringify({ calls: [raw] }));
    const parsed = parseNativeToolCallReply(text, [custom]);
    expect(parsed.issues).toEqual([]); expect(parsed.namespaceCompletions).toBe(1);
    expect(parsed.calls[0]).toMatchObject({ namespace: custom.namespace, arguments: { input } });
    expect(JSON.parse(splitNativeToolCallBlocks(text).blocks[0]!.body).calls[0]).toEqual(raw);
    for (const catalog of [[], [custom, custom], [custom, { ...custom, namespace: "other", freeform: false }]]) {
      expect(parseNativeToolCallReply(text, catalog).issues).toHaveLength(1);
    }
    for (const bad of [{ ...raw, input: undefined }, { ...raw, input: 7 }, { ...raw, type: "function_call" }, { ...raw, extra: true }]) {
      const rejected = parseNativeToolCallReply(block(JSON.stringify({ calls: [bad] })), [custom]);
      expect(rejected.calls).toEqual([]); expect(rejected.issues).toHaveLength(1); expect(rejected.namespaceCompletions).toBe(0);
    }
    const duplicateExplicit = parseNativeToolCallReply(block(JSON.stringify({ calls: [{ ...raw, namespace: custom.namespace }] })), [custom, custom]);
    expect(duplicateExplicit.calls).toEqual([]); expect(duplicateExplicit.issues[0]?.category).toBe("tool_namespace");
    const badArguments = parseNativeToolCallReply(block(JSON.stringify({ calls: [{ name: execCommand.name, arguments: { cmd: 42 } }] })), [{ ...execCommand, namespace: "functions" }]);
    expect(badArguments.issues[0]?.category).toBe("arguments_schema"); expect(badArguments.namespaceCompletions).toBe(0);
  });

  test("tool_search call is flagged for the tool_search_call relay", () => {
    const parsed = parseNativeToolCallReply(
      block('{"calls":[{"name":"tool_search","arguments":{"query":"browser","limit":5}}]}'),
      TOOLS,
    );
    expect(parsed.issues).toHaveLength(0);
    expect(parsed.calls[0]!.toolSearch).toBe(true);
  });

  test("bare JSON array block is tolerated and multiple blocks merge in order", () => {
    const parsed = parseNativeToolCallReply(
      block('[{"name":"exec_command","arguments":{"cmd":"a"}}]')
      + block('{"calls":[{"name":"exec_command","arguments":{"cmd":"b"}}]}'),
      TOOLS,
    );
    expect(parsed.issues).toHaveLength(0);
    expect(parsed.calls.map(call => call.arguments.cmd)).toEqual(["a", "b"]);
    expect(parsed.blockCount).toBe(2);
  });

  test("duplicate same-tool calls are allowed", () => {
    const parsed = parseNativeToolCallReply(
      block('{"calls":[{"name":"exec_command","arguments":{"cmd":"a"}},{"name":"exec_command","arguments":{"cmd":"b"}}]}'),
      TOOLS,
    );
    expect(parsed.issues).toHaveLength(0);
    expect(parsed.calls).toHaveLength(2);
  });

  test("tolerates CRLF line endings", () => {
    const reply = "Text.\r\n```codex_tool_calls\r\n{\"calls\":[{\"name\":\"exec_command\",\"arguments\":{\"cmd\":\"x\"}}]}\r\n```\r\n";
    const parsed = parseNativeToolCallReply(reply, TOOLS);
    expect(parsed.issues).toHaveLength(0);
    expect(parsed.calls).toHaveLength(1);
  });

  test("unknown tool is reported and dropped", () => {
    const parsed = parseNativeToolCallReply(
      block('{"calls":[{"name":"shell","arguments":{"cmd":"ls"}},{"name":"exec_command","arguments":{"cmd":"ls"}}]}'),
      TOOLS,
    );
    expect(parsed.calls).toHaveLength(1);
    expect(parsed.issues).toHaveLength(1);
    expect(parsed.issues[0]!.problem).toContain("unknown tool");
    expect(parsed.issues[0]!.wireName).toBe("shell");
  });

  test("identity corrections show exact current declarations without accepting joined or ambiguous names", () => {
    const namespaced = { ...execCommand, namespace: "functions" };
    const other = { ...execCommand, namespace: "other" };
    for (const raw of [
      { name: "functions.exec_command" }, { name: "functions__exec_command" },
      { name: "exec_command", namespace: "wrong" }, { name: "exec_command" },
    ]) {
      const parsed = parseNativeToolCallReply(block(JSON.stringify({ calls: [{ ...raw, arguments: { cmd: "private" } }] })), [namespaced, other]);
      expect(parsed.calls).toEqual([]);
      const correction = formatNativeToolCallCorrection(parsed.issues);
      expect(correction).toContain('"namespace":"functions","name":"exec_command"');
      expect(correction).toContain('"type":"function_call"');
      expect(correction).toContain("separate namespace and name");
      expect(nativeToolCallIssueDiagnostics(parsed.issues).issues[0]).toMatchObject({ identity: {
        declaredToolCount: 2, namespaceSupplied: Object.hasOwn(raw, "namespace"),
        exactNameMatches: raw.name === "exec_command" ? 2 : 0,
        joinedNameMatches: raw.name === "exec_command" ? 0 : 1,
      } });
    }
    const exactJoinedGlobal = { ...execCommand, name: "functions.exec_command" };
    const parsed = parseNativeToolCallReply(block(JSON.stringify({ calls: [{ name: exactJoinedGlobal.name, arguments: { cmd: "ok" } }] })), [namespaced, exactJoinedGlobal]);
    expect(parsed.issues).toEqual([]);
    expect(parsed.calls[0]?.wireName).toBe(toolIdentityKey(undefined, exactJoinedGlobal.name));
  });

  test("unknown Code Mode exports get gateway guidance, never synthesized top-level identities", () => {
    const gateway: CodexTool = { ...applyPatch, name: "exec", namespace: "functions" };
    const invalid = block(JSON.stringify({ calls: [{ name: "multi_agent_v1__spawn_agent", arguments: { message: "private task" } }] }));
    const parsed = parseNativeToolCallReply(invalid, [gateway]);
    expect(parsed.calls).toEqual([]);
    const correction = formatNativeToolCallCorrection(parsed.issues);
    expect(correction).toContain('"type":"custom_tool_call","namespace":"functions","name":"exec"');
    expect(correction).toContain("ALL_TOOLS");
    expect(correction).toContain("does not add top-level declarations");
    expect(correction).toContain("raw input");
    expect(nativeToolCallIssueDiagnostics(parsed.issues).issues[0]).toMatchObject({ identity: {
      declaredToolCount: 1, exactNameMatches: 0, joinedNameMatches: 0, execGatewayAvailable: true, toolSearchAvailable: false,
    } });
    const input = 'const result = await tools.multi_agent_v1__spawn_agent({message: "fixture\\nonly"});\ntext(result);';
    const fixed = parseNativeToolCallReply(block(JSON.stringify({ calls: [{ type: "custom_tool_call", namespace: "functions", name: "exec", input }] })), [gateway]);
    expect(fixed.issues).toEqual([]);
    expect(fixed.calls[0]).toMatchObject({ name: "exec", namespace: "functions", freeform: true, arguments: { input } });
    const noGateway = formatNativeToolCallCorrection(parseNativeToolCallReply(invalid, [execCommand]).issues);
    expect(noGateway).not.toContain('"name":"exec"');
  });

  test("discovery updates the current native catalog while Code Mode result text does not", () => {
    const declaration = { type: "namespace", name: "multi_agent_v1", tools: [{
      type: "function", name: "spawn_agent", description: "Fixture delegation", parameters: {
        type: "object", properties: { message: { type: "string" } }, required: ["message"], additionalProperties: false,
      },
    }] };
    const body = { model: "fixture", tools: [{ type: "tool_search", execution: "client" }] };
    const reply = block(JSON.stringify({ calls: Array.from({ length: 3 }, (_, i) => ({
      type: "function_call", name: "spawn_agent", namespace: "multi_agent_v1", arguments: { message: `Task ${i}` },
    })) }));
    const before = parseRequest({ ...body, input: "Discover fixture tools" });
    const missing = parseNativeToolCallReply(reply, before.context.tools ?? []);
    expect(missing.calls).toEqual([]);
    expect(formatNativeToolCallCorrection(missing.issues)).toContain('"type":"tool_search_call","name":"tool_search"');
    const after = parseRequest({ ...body, input: [
      { role: "user", content: "Discover fixture tools" },
      { type: "tool_search_call", call_id: "search_fixture", arguments: { query: "fixture" } },
      { type: "tool_search_output", call_id: "search_fixture", status: "completed", tools: [declaration] },
    ] });
    const valid = parseNativeToolCallReply(reply, after.context.tools ?? []);
    expect(valid.issues).toEqual([]);
    expect(valid.calls.map(call => call.arguments)).toEqual([{ message: "Task 0" }, { message: "Task 1" }, { message: "Task 2" }]);
    expect(valid.calls.every(call => call.wireName === toolIdentityKey("multi_agent_v1", "spawn_agent"))).toBe(true);
    const invalidSchema = parseNativeToolCallReply(reply.replace('"Task 0"', "7"), after.context.tools ?? []);
    expect(invalidSchema.issues[0]?.category).toBe("arguments_schema");
    const failedSearch = parseRequest({ ...body, input: [{
      type: "tool_search_output", call_id: "search_fixture", status: "failed", tools: [declaration],
    }] });
    expect(parseNativeToolCallReply(reply, failedSearch.context.tools ?? []).calls).toEqual([]);
    // A fresh current registry without the declaration cannot inherit a prior parser's index.
    expect(parseNativeToolCallReply(reply, before.context.tools ?? []).calls).toEqual([]);
    const nested = parseRequest({ model: "fixture", tools: [{ type: "namespace", name: "functions", tools: [{
      type: "custom", name: "exec", description: "Use ALL_TOOLS to discover nested exports.",
    }] }], input: [
      { type: "custom_tool_call", namespace: "functions", name: "exec", call_id: "catalog_fixture", input: "text(ALL_TOOLS);" },
      { type: "custom_tool_call_output", call_id: "catalog_fixture", output: JSON.stringify({ tools: [declaration] }) },
    ] });
    expect(nested.context.tools).toHaveLength(1);
    const rejected = parseNativeToolCallReply(reply, nested.context.tools ?? []);
    expect(rejected.calls).toEqual([]);
    expect(formatNativeToolCallCorrection(rejected.issues)).toContain("does not add top-level declarations");
  });

  test("missing and non-object arguments are reported", () => {
    const parsed = parseNativeToolCallReply(
      block('{"calls":[{"name":"exec_command"},{"name":"exec_command","arguments":"ls"}]}'),
      TOOLS,
    );
    expect(parsed.calls).toHaveLength(0);
    expect(parsed.issues).toHaveLength(2);
    expect(parsed.issues[0]!.problem).toContain("must be a JSON object");
    expect(parsed.issues[1]!.problem).toContain("must be a JSON object");
  });

  test("unsupported call fields are rejected", () => {
    const parsed = parseNativeToolCallReply(
      block('{"calls":[{"name":"exec_command","arguments":{"cmd":"ls"},"reason":"list files"}]}'),
      TOOLS,
    );
    expect(parsed.calls).toHaveLength(0);
    expect(parsed.issues[0]!.problem).toContain("reason");
  });

  test("schema violations surface as issues", () => {
    const parsed = parseNativeToolCallReply(
      block('{"calls":[{"name":"exec_command","arguments":{"workdir":"/tmp"}}]}'),
      TOOLS,
    );
    expect(parsed.calls).toHaveLength(0);
    expect(parsed.issues[0]!.problem).toContain("do not match its schema");
    expect(parsed.issues[0]!.problem).toContain("cmd");
  });

  test("malformed JSON and invalid block shapes remain issues at EOF", () => {
    const parsed = parseNativeToolCallReply(
      "```codex_tool_calls\n{\"calls\":[}\n```\n```codex_tool_calls\n{}",
      TOOLS,
    );
    expect(parsed.calls).toHaveLength(0);
    const problems = parsed.issues.map(issue => issue.problem);
    expect(problems.some(problem => problem.includes("not valid JSON"))).toBe(true);
    expect(problems.some(problem => problem.includes("block must be"))).toBe(true);
  });

  test("an empty call list is flagged", () => {
    const parsed = parseNativeToolCallReply(block('{"calls":[]}'), TOOLS);
    expect(parsed.calls).toHaveLength(0);
    expect(parsed.issues).toHaveLength(1);
    expect(parsed.issues[0]!.problem).toContain("no calls");
  });

  test("completed EOF closes a tool fence only when its entire body is valid", () => {
    const body = '{"calls":[{"name":"exec_command","arguments":{"cmd":"echo literal_backslash \\\\ done"}}]}';
    const eof = parseNativeToolCallReply("Running.\n```codex_tool_calls\n" + body, TOOLS);
    expect(eof).toEqual(parseNativeToolCallReply("Running.\n```codex_tool_calls\n" + body + "\n```", TOOLS));
    expect(eof.issues).toEqual([]);
    expect(eof.calls).toHaveLength(1);
    expect(eof.visibleText).toBe("Running.");
    for (const invalid of [body.slice(0, -1), body + "\nextra prose", body.replace("exec_command", "unknown_tool"),
      body.replace('"cmd":', '"missing_required":')]) {
      expect(parseNativeToolCallReply("```codex_tool_calls\n" + invalid, TOOLS).issues.length).toBeGreaterThan(0);
    }
  });

  test("a plain json fence with no marker is never a tool call", () => {
    const parsed = parseNativeToolCallReply(
      "Example payload:\n```json\n{\"calls\":[{\"name\":\"exec_command\",\"arguments\":{\"cmd\":\"ls\"}}]}\n```",
      TOOLS,
    );
    expect(parsed.blockCount).toBe(0);
    expect(parsed.calls).toHaveLength(0);
    expect(parsed.issues).toHaveLength(0);
  });
});

describe("browser-extracted native reply (P5 live shape)", () => {
  test("ChatGPT's DOM label-plus-anonymous-fence markdown parses into a call", () => {
    // Reproduces the captured live turn: turndown keeps the code header label as escaped text
    // and serializes <pre> without the info string. The JSON body survives verbatim.
    const html = [
      "<div><p>我会读取 notes.txt。</p></div>",
      "<div class=\"markdown\"><p>codex_tool_calls</p>",
      "<pre><code>{\"calls\":[{\"name\":\"exec_command\",\"arguments\":{\"cmd\":\"Get-Content notes.txt\",\"workdir\":\"C:\\\\tmp\",\"max_output_tokens\":4000}}]}</code></pre></div>",
    ].join("");
    const markdown = chatGptHtmlToMarkdown(html);
    expect(markdown).toContain("codex\\_tool\\_calls");
    expect(markdown).not.toContain("```codex_tool_calls");

    const parsed = parseNativeToolCallReply(markdown, TOOLS);
    expect(parsed.issues).toHaveLength(0);
    expect(parsed.calls).toHaveLength(1);
    expect(parsed.calls[0]).toMatchObject({
      wireName: toolIdentityKey(undefined, "exec_command"),
      arguments: { cmd: "Get-Content notes.txt", workdir: "C:\\tmp", max_output_tokens: 4000 },
    });
    expect(parsed.visibleText).toBe("我会读取 notes.txt。");
  });
});

describe("formatNativeToolCallCorrection", () => {
  test("lists every problem and demands one corrected block", () => {
    const text = formatNativeToolCallCorrection([
      { callIndex: 0, wireName: "exec_command", problem: "arguments do not match its schema: /cmd: must be string" },
      { callIndex: null, problem: "block is not valid JSON (bad token)" },
    ]);
    expect(text).toContain("<codex_tool_call_correction>");
    expect(text).toContain("- call 1 (exec_command): arguments do not match its schema");
    expect(text).toContain("- block: block is not valid JSON");
    expect(text).toContain("```" + CODEX_TOOL_CALLS_FENCE);
    expect(text).toContain("</codex_tool_call_correction>");
  });
});

describe("page-tool and reply-length contract", () => {
  test("names page tools as outside Codex, ends a block-less round, and imposes no reply size", () => {
    const contract = nativeToolCallContractLines().join("\n");
    expect(contract).toContain("cannot reach the Codex workspace");
    expect(contract).toContain("functions.*");
    expect(contract).toContain("every reply must contain the next codex_tool_calls block");
    expect(contract).toContain("never enough on its own");
    expect(contract).not.toMatch(/maximum size|keep the final answer|well within/i);
  });

  test("keeps public web research available and separate from Codex execution", () => {
    const contract = nativeToolCallContractLines().join("\n");
    expect(contract).toContain("web search and page reading may gather them");
    expect(contract).toContain("never a Codex execution");
  });

  test("states what page tools cannot reach without forbidding them", () => {
    for (const text of [nativeToolCallContractLines().join("\n"), nativeToolCallReminderLines().join("\n")]) {
      expect(text).toContain("Only a fenced codex_tool_calls JSON block reaches Codex");
      expect(text).toContain("do not mean Codex tools are unavailable");
      expect(text).not.toMatch(/never address|do not attempt|do not run it|must not use/i);
    }
  });

  test("the short reminder keeps the block, final answer and wait rules", () => {
    const reminder = nativeToolCallReminderLines().join("\n");
    expect(reminder).toContain("block format of this conversation's bridge protocol");
    expect(reminder).toContain("every reply must contain the next codex_tool_calls block");
    expect(reminder).toContain("longest timeout");
    expect(reminder.length).toBeLessThan(800);
  });
});

describe("nativeToolCallContractLines", () => {
  test("documents the fence, exact names, JSON-only rule, and freeform input", () => {
    const lines = nativeToolCallContractLines();
    const joined = lines.join("\n");
    expect(joined).toContain(CODEX_TOOL_CALLS_FENCE);
    expect(joined).toContain("exact declared namespace, name and kind");
    expect(joined).toContain('"input":"<raw source>"');
    expect(joined).toContain("JSON escaping is transport encoding only");
  });
});

describe("bridge round-trip of parsed native calls", () => {
  const bridgeMaps = {
    toolNsMap: new Map(TOOLS.map(tool => [toolIdentityKey(tool.namespace, tool.name), { namespace: tool.namespace ?? "", name: tool.name }])),
    freeformToolNames: new Set([toolIdentityKey(undefined, "apply_patch")]),
    toolSearchToolNames: new Set([toolIdentityKey(undefined, "tool_search")]),
  };
  const toEvents = (calls: {
    id: string;
    wireName: string;
    namespace?: string;
    freeform: boolean;
    toolSearch: boolean;
    arguments: Record<string, unknown>;
  }[]): AdapterEvent[] => {
    const events: AdapterEvent[] = [];
    for (const call of calls) {
      events.push({ type: "tool_call_start", id: call.id, name: call.wireName });
      events.push({
        type: "tool_call_delta",
        arguments: JSON.stringify(call.arguments ?? {}),
      });
      events.push({ type: "tool_call_end" });
    }
    events.push({ type: "done", stopReason: "tool_use", endTurn: false });
    return events;
  };

  test("function call serializes with a JSON-string arguments payload", () => {
    const parsed = parseNativeToolCallReply(
      block('{"calls":[{"name":"exec_command","arguments":{"cmd":"echo ok"}}]}'),
      TOOLS,
    );
    const json = buildResponseJSON(
      toEvents(parsed.calls.map((call, i) => ({ id: `call_${i + 1}`, ...call }))),
      "probe-model",
      bridgeMaps,
    );
    const item = (json.output as Record<string, unknown>[]).find(candidate => candidate.type === "function_call");
    expect(item).toBeDefined();
    expect((item as { arguments: unknown }).arguments).toBe('{"cmd":"echo ok"}');
    expect((item as { name: unknown }).name).toBe("exec_command");
  });

  test("namespaced call keeps its namespace field", () => {
    const parsed = parseNativeToolCallReply(
      block('{"calls":[{"namespace":"mcp__context7","name":"resolve","arguments":{"query":"x"}}]}'),
      TOOLS,
    );
    const json = buildResponseJSON(
      toEvents(parsed.calls.map((call, i) => ({ id: `call_${i + 1}`, ...call }))),
      "probe-model",
      bridgeMaps,
    );
    const item = (json.output as Record<string, unknown>[]).find(candidate => candidate.type === "function_call");
    expect(item).toMatchObject({ namespace: "mcp__context7", name: "resolve" });
  });

  test("freeform call serializes as custom_tool_call with raw input", () => {
    const parsed = parseNativeToolCallReply(
      block('{"calls":[{"name":"apply_patch","arguments":{"input":"*** Begin Patch"}}]}'),
      TOOLS,
    );
    const json = buildResponseJSON(
      toEvents(parsed.calls.map((call, i) => ({ id: `call_${i + 1}`, ...call }))),
      "probe-model",
      bridgeMaps,
    );
    const item = (json.output as Record<string, unknown>[]).find(candidate => candidate.type === "custom_tool_call");
    expect(item).toMatchObject({ name: "apply_patch", input: "*** Begin Patch" });
  });

  test("tool_search call serializes as a client-executed tool_search_call", () => {
    const parsed = parseNativeToolCallReply(
      block('{"calls":[{"name":"tool_search","arguments":{"query":"browser","limit":5}}]}'),
      TOOLS,
    );
    const json = buildResponseJSON(
      toEvents(parsed.calls.map((call, i) => ({ id: `call_${i + 1}`, ...call }))),
      "probe-model",
      bridgeMaps,
    );
    const item = (json.output as Record<string, unknown>[]).find(candidate => candidate.type === "tool_search_call");
    expect(item).toMatchObject({
      execution: "client",
      arguments: { query: "browser", limit: 5 },
    });
  });
});
