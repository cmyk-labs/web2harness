import { expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { STDIO_DEFAULT_MAX_BUFFER_SIZE } from "@modelcontextprotocol/sdk/shared/stdio.js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { defaultBrokerEndpoint } from "../../../../src/config";
import { TurnBroker } from "../../../../src/adapters/chatgpt-web/tools/turn-broker";
import { HANDOFF_V1, HANDOFF_V2, type HandoffProtocol } from "../../../../launcher/shared/handoff-protocol.cjs";

function answerAtLength(length: number): string {
  const head = "  完整正文🙂\r\n```text\r\n", tail = "\r\n```\n尾部：e\u0301 \\literal\t  ";
  // Exercise Unicode throughout a >5M answer while staying inside the unchanged
  // SDK 10MiB serialized-message resource budget (distinct from UTF-16 length).
  const unit = "汉字🙂\r\n" + "fixture text ".repeat(8), remaining = length - head.length - tail.length;
  return head + unit.repeat(Math.floor(remaining / unit.length)) + "x".repeat(remaining % unit.length) + tail;
}

const modes: { contract: "native" | "safe"; protocol?: HandoffProtocol }[] = [
  { contract: "native", protocol: HANDOFF_V1 }, { contract: "native", protocol: HANDOFF_V2 },
  { contract: "safe", protocol: HANDOFF_V1 }, { contract: "safe", protocol: HANDOFF_V2 }, { contract: "safe" },
];

for (const { contract, protocol } of modes) test(`${contract} ${protocol ?? "legacy"} MCP final accepts the former 5M boundary without changing Unicode or whitespace`, async () => {
  const parent = resolve(tmpdir()), root = mkdtempSync(join(parent, "w2h-mcp-final-length-"));
  const broker = TurnBroker.forSocket(defaultBrokerEndpoint(root));
  const environment = { cwd: root, roots: [root], writableRoots: [], tools: [],
    sandboxPolicy: { type: "readOnly" as const, networkAccess: false } };
  const client = new Client({ name: "mcp-final-length-fixture", version: "1" });
  const transport = new StdioClientTransport({ command: process.execPath,
    args: ["src/cli.ts", "mcp", "--broker-socket", broker.socketPath, "--contract", contract,
      ...(protocol ? ["--protocol", protocol] : [])], cwd: process.cwd(), stderr: "pipe" });
  const manual = contract === "safe", nonce = "fixture_surface_nonce_0123456789";
  const toolName = protocol ? "codex_finish_turn" : "codex_turn_complete";
  let stderr = "", phase = "connect";
  transport.stderr?.on("data", chunk => { stderr = (stderr + chunk.toString()).slice(-4_000); });
  try {
    await client.connect(transport);
    for (const length of [5_000_000, 5_100_001]) {
      phase = `register ${length}`;
      const token = protocol
        ? await broker.registerHandoff(environment, { protocol, ...(manual ? { surfaceNonce: nonce } : {}) })
        : await broker.registerSafe(environment, nonce);
      const reference = manual ? { request_id: token } : { turn_token: token };
      if (manual) {
        broker.confirmSafeTurnSent(token, nonce);
        expect((await client.callTool({ name: "codex_turn_start", arguments: reference })).isError).not.toBe(true);
      }
      for (const invalid of ["", " \r\n\t"]) {
        expect((await client.callTool({ name: toolName, arguments: { ...reference, final_answer: invalid } })).isError).toBe(true);
      }
      const answer = answerAtLength(length);
      expect(answer.length).toBe(length);
      if (length > 5_000_000) {
        let codePoints = 0;
        for (const _ of answer) codePoints++;
        expect(codePoints).toBeGreaterThan(5_000_000);
      }
      const wireBytes = Buffer.byteLength(JSON.stringify({ jsonrpc: "2.0", id: 100,
        method: "tools/call", params: { name: toolName, arguments: { ...reference, final_answer: answer } } }) + "\n");
      expect(wireBytes).toBeGreaterThan(length);
      expect(wireBytes).toBeLessThan(STDIO_DEFAULT_MAX_BUFFER_SIZE);
      const submit = () => client.callTool({ name: toolName, arguments: { ...reference, final_answer: answer } });
      phase = `submit ${length}`;
      expect((await submit()).isError).not.toBe(true);
      const received = protocol ? await broker.waitForHandoffIntent(token) : await broker.waitForSafeCompletion(token);
      const delivered = typeof received === "string" ? received : received.kind === "final" ? received.answer : undefined;
      // Boolean comparisons keep an eventual failure from printing megabytes of fixture content.
      expect(delivered === answer).toBe(true);
      expect(Buffer.from(delivered!).equals(Buffer.from(answer))).toBe(true);
      expect((await submit()).isError).not.toBe(true);
      expect((await client.callTool({ name: toolName, arguments: { ...reference, final_answer: answer + "changed" } })).isError).toBe(true);
      broker.revoke(token);
    }
    const listed = await client.listTools();
    const schema = listed.tools.find(tool => tool.name === toolName)!.inputSchema;
    expect(schema.properties?.final_answer).toMatchObject({ type: "string", minLength: 1 });
    expect(schema.properties?.final_answer).not.toHaveProperty("maxLength");
    // Removing the final-answer ceiling must not change request identity or tool input bounds.
    expect(schema.properties?.[manual ? "request_id" : "turn_token"]).toMatchObject({ minLength: 20, maxLength: 256 });
    if (!protocol) {
      expect(listed.tools.find(tool => tool.name === "codex_apply_patch")!.inputSchema.properties?.patch).toMatchObject({ maxLength: 5_000_000 });
      expect(listed.tools.find(tool => tool.name === "codex_tool_call")!.inputSchema.properties?.input).toMatchObject({ maxLength: 5_000_000 });
    }
  } catch (error) {
    if (error instanceof Error && error.message.includes("Connection closed")) {
      throw new Error(`Fixture MCP closed during ${phase}: ${stderr}`, { cause: error });
    }
    throw error;
  } finally {
    try { await client.close(); } finally {
      await broker.close();
      if (resolve(root) !== root || !root.startsWith(join(parent, "w2h-mcp-final-length-"))) throw new Error("Fixture ownership mismatch");
      rmSync(root, { recursive: true, force: true });
    }
  }
}, 30_000);
