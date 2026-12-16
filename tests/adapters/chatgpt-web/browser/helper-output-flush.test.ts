import { expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { LauncherBrowserHelperClient } from "../../../../src/adapters/chatgpt-web/browser/launcher-helper-client";
import { LAUNCHER_BROWSER_HOST_KIND, LAUNCHER_BROWSER_IDLE_URL } from "../../../../src/browser/launcher-client";

function directory() {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "w2h-helper-flush-"));
  return { root, remove() {
    expect(dirname(root)).toBe(realpathSync(tmpdir()));
    expect(basename(root).startsWith("w2h-helper-flush-")).toBe(true);
    rmSync(root, { recursive: true });
  } };
}
async function until(predicate: () => boolean) {
  for (let i = 0; i < 500; i++) { if (predicate()) return; await Bun.sleep(10); }
  throw new Error("Helper fixture did not reach expected state");
}

test.each(["result", "incomplete", "error", "disconnect"])("real helper drains queued %s before shutdown, or fails a broken pipe", async kind => {
  const f = directory(), script = join(f.root, "helper.ts");
  writeFileSync(script, `
    import { ChatGptBrowserWorker } from ${JSON.stringify(new URL("../../../../src/adapters/chatgpt-web/browser/browser-worker.ts", import.meta.url).href)};
    import { ChatGptIncompleteResponse } from ${JSON.stringify(new URL("../../../../src/adapters/chatgpt-web/adapter-error.ts", import.meta.url).href)};
    const write = process.stdout.write.bind(process.stdout);
    process.stdout.write = function(chunk, ...args) {
      if (typeof chunk === "string" && chunk.length > 5_000_000) process.stderr.write("FIXTURE_LARGE_WRITE\\n");
      return write(chunk, ...args);
    };
    ChatGptBrowserWorker.prototype.run = async function(turn) {
      const text = "PRIVATE_FLUSH_" + "正文🙂\\n".repeat(1_000_001);
      if (${JSON.stringify(kind)} === "error") { turn.onTextDelta(text); throw new Error("fixture terminal failure"); }
      if (${JSON.stringify(kind)} === "incomplete") throw new ChatGptIncompleteResponse(text);
      return text;
    };
    await import(${JSON.stringify(new URL("../../../../src/adapters/chatgpt-web/browser/browser-helper-main.ts", import.meta.url).href)});
  `);
  const child = spawn(process.execPath, [script], { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
  const messages: any[] = [], logs: string[] = [];
  let malformedLines = 0;
  createInterface({ input: child.stdout }).on("line", line => {
    try { messages.push(JSON.parse(line)); } catch { malformedLines++; }
  });
  createInterface({ input: child.stderr }).on("line", line => { logs.push(line); });
  const closed = new Promise<void>(resolve => child.once("close", () => resolve()));
  try {
    await until(() => messages.some(message => message.type === "ready"));
    child.stdout.pause();
    child.stdin.write(JSON.stringify({ type: "run", id: "flush_fixture", config: {
      appName: "IPC fixture", browserHostDescriptorPath: join(f.root, "unused.json"), autoApproveToolCalls: false,
    }, turn: { traceId: "flush_fixture", modelId: "gpt-6-sol", capabilities: {
      localToolsEnabled: false, solAvailable: true, extraHighAvailable: false, proAvailable: false,
    } } }) + "\n");
    await until(() => logs.includes("FIXTURE_LARGE_WRITE"));
    if (kind === "disconnect") child.stdout.destroy();
    else {
      child.stdin.write('{"type":"shutdown"}\n');
      await Bun.sleep(30);
      expect(child.exitCode).toBeNull(); // The parent has not drained the >5M terminal/progress line.
      child.stdout.resume();
    }
    await closed;
    expect(child.exitCode).toBe(kind === "disconnect" ? 1 : 0);
    if (kind !== "disconnect") {
      expect(malformedLines).toBe(0);
      const terminal = messages.filter(message => ["result", "incomplete", "error"].includes(message.type));
      expect(terminal).toHaveLength(1);
      expect(terminal[0].type).toBe(kind);
      if (kind === "error") expect(terminal[0].message).toBe("fixture terminal failure");
      else expect(terminal[0].text).toBe("PRIVATE_FLUSH_" + "正文🙂\n".repeat(1_000_001));
    }
    expect(logs.join("\n")).not.toContain("PRIVATE_FLUSH_");
  } finally {
    child.stdout.resume();
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await closed;
    f.remove();
  }
}, 20_000);

test.each(["tail", "crash", "drain-timeout", "abort"])("client handles exit/stdio ordering: %s", async mode => {
  const f = directory(), script = join(f.root, "child.ts"), descriptor = join(f.root, "launcher.json");
  writeFileSync(script, `
    import { createInterface } from "node:readline";
    console.log(JSON.stringify({type:"ready"}));
    createInterface({input:process.stdin}).on("line", line => {
      const m=JSON.parse(line);
      if (m.type === "run") {
        if (${JSON.stringify(mode)} === "crash") process.exit(7);
        console.log(JSON.stringify({type:"event", id:m.id, event:"heartbeat"}));
      }
      if (m.type === "deliver") process.stdout.write(JSON.stringify({type:"result", id:"exit_fixture", text:"final tail"})+"\\n", () => process.exit(0));
      if (m.type === "shutdown") process.exit(0);
    });
  `);
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => Response.json({ ok: true, cancelledByUser: false }) });
  writeFileSync(descriptor, JSON.stringify({ version: 3, kind: LAUNCHER_BROWSER_HOST_KIND, profile: "development", pid: process.pid,
    endpoint: `http://127.0.0.1:${server.port}`, control: { endpoint: `http://127.0.0.1:${server.port}`, token: "fixture-control-token-0123456789abcdefghijklmnop" },
    helper: { executable: process.execPath, script }, partition: "persist:web2harness-dev-chatgpt", idleUrl: LAUNCHER_BROWSER_IDLE_URL,
    surfaceId: "launcher_surface_id_0123456789AB", surfaceTargets: { launcher_surface_id_0123456789AB: "fixture-target" }, createdAt: new Date().toISOString() }), { mode: 0o600 });
  const client = new LauncherBrowserHelperClient({ appName: "IPC fixture", browserHost: "launcher", browserHostDescriptorPath: descriptor,
    browserHelperScriptPath: script, storageStatePath: "unused", chromeExecutablePath: "unused", headed: false,
    autoApproveToolCalls: false, useSavedChats: false });
  const controller = new AbortController(), running = Promise.withResolvers<void>();
  let child: ReturnType<typeof spawn> | undefined;
  try {
    const outcome = client.run({ traceId: "exit_fixture", modelId: "gpt-6-sol", abortSignal: controller.signal,
      capabilities: { localToolsEnabled: false, solAvailable: true, extraHighAvailable: false, proAvailable: false },
      prepare: async () => ({ text: "fixture", images: [], release() {} }), onTextDelta() {}, onHeartbeat: () => running.resolve(),
    }).then(value => ({ value }), error => ({ error }));
    if (mode !== "crash") {
      await running.promise;
      child = (client as any).child;
      // Exercise the actual installed exit/close handlers with exit preceding readable tail bytes.
      child!.emit("exit", 0, null);
      expect((client as any).child).toBe(child);
      if (mode === "tail") child!.stdin!.write('{"type":"deliver"}\n');
      if (mode === "abort") {
        (child as any).exitCode = 0;
        controller.abort();
        const result = await Promise.race([outcome, Bun.sleep(250).then(() => ({ error: new Error("Cancellation waited for stdio drain") }))]);
        expect(result).toMatchObject({ error: { name: "AbortError" } });
        (child as any).exitCode = null;
      }
    }
    const result = await outcome;
    if (mode === "tail") expect(result).toEqual({ value: "final tail" });
    if (mode === "crash") expect(result).toMatchObject({ error: { message: "Launcher browser helper exited with status 7" } });
    if (mode === "drain-timeout") expect(result).toMatchObject({ error: { message: "Launcher browser helper exited before its output drained (stdio drain timeout)" } });
  } finally {
    await client.close();
    if (child && child.exitCode === null && child.signalCode === null) {
      const closed = new Promise<void>(resolve => child!.once("close", () => resolve()));
      child.kill(); await closed;
    }
    await server.stop(true);
    f.remove();
  }
}, 15_000);
