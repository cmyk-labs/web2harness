import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { defaultBrokerEndpoint } from "../src/config";
import { VERSION } from "../src/version";

const require = createRequire(import.meta.url);
const { validateRuntimeBundle } = require("../launcher/electron/installation/runtime-install.cjs") as {
  validateRuntimeBundle: (
    runtimeRoot: string,
    identity: { version: string; platform: string; arch: string },
  ) => string;
};

const sourceBundle = resolve(process.argv[2] ?? "dist/runtime");
const sourceRoot = resolve(import.meta.dir, "..");
const smokeParent = resolve(process.env.WEB2HARNESS_SMOKE_PARENT ?? homedir());
const root = mkdtempSync(join(smokeParent, ".web2harness-release-smoke-"));
const firstLocation = join(root, "first-location");
const runtimeRoot = join(root, "relocated-runtime");
cpSync(sourceBundle, firstLocation, { recursive: true, verbatimSymlinks: true });
renameSync(firstLocation, runtimeRoot);
validateRuntimeBundle(runtimeRoot, {
  version: VERSION,
  platform: process.platform,
  arch: process.arch,
});

const manifest = JSON.parse(readFileSync(join(runtimeRoot, "manifest.json"), "utf8")) as Record<string, unknown>;
if (manifest.schemaVersion !== 2
  || manifest.appVersion !== VERSION
  || manifest.playwright !== "1.62.0"
  || !Array.isArray(manifest.files)
  || manifest.files.length === 0
  || !/^[a-f0-9]{64}$/.test(String(manifest.bundleId ?? ""))) {
  throw new Error(`Unexpected runtime manifest: ${JSON.stringify(manifest)}`);
}
if (typeof manifest.launcher !== "string" || typeof manifest.entrypoint !== "string") {
  throw new Error(`Runtime manifest has no launcher or entrypoint: ${JSON.stringify(manifest)}`);
}
const launcher = join(runtimeRoot, manifest.launcher);
const runtimeExecutable = join(runtimeRoot, "runtime", process.platform === "win32" ? "bun.exe" : "bun");
const entrypoint = join(runtimeRoot, manifest.entrypoint);
const runtimeCommand = [runtimeExecutable, entrypoint];
const cliBundle = readFileSync(join(runtimeRoot, "app", "cli.js"), "utf8");
const launcherText = readFileSync(launcher, "utf8");
for (const forbidden of [sourceRoot, dirname(sourceBundle), "/private/tmp/web2harness-verify", "/tmp/web2harness-verify"]) {
  if (cliBundle.includes(forbidden) || launcherText.includes(forbidden)) {
    throw new Error(`Runtime artifact embeds an ephemeral build path: ${forbidden}`);
  }
}

const version = Bun.spawnSync([...runtimeCommand, "--version"], { stdout: "pipe", stderr: "pipe" });
if (version.exitCode !== 0 || version.stdout.toString().trim() !== VERSION) {
  throw new Error(`Relocated launcher failed: ${version.stderr.toString()}`);
}

const resourceSmoke = Bun.spawnSync([runtimeExecutable, "-e", `
  const { get_encoding } = require('tiktoken');
  const encoder = get_encoding('cl100k_base');
  if (encoder.encode('runtime resource check').length === 0) throw Error('Tokenizer failed');
  encoder.free();
  if (require('playwright-core').chromium.name() !== 'chromium') throw Error('Playwright failed');
  require('chromium-bidi/lib/cjs/bidiMapper/BidiMapper');
  require('chromium-bidi/lib/cjs/cdp/CdpConnection');
`], { cwd: join(runtimeRoot, "app"), stdout: "pipe", stderr: "pipe" });
if (resourceSmoke.exitCode !== 0) throw new Error(`Relocated runtime resources failed: ${resourceSmoke.stderr.toString()}`);
// Every other dependency is bundled into the entry files.
for (const bundled of ["@modelcontextprotocol/sdk", "turndown", "zod"]) {
  if (existsSync(join(runtimeRoot, "app", "node_modules", ...bundled.split("/")))) {
    throw new Error(`Runtime ships a bundled dependency in node_modules: ${bundled}`);
  }
}
const helperSmoke = Bun.spawnSync(["node", join(runtimeRoot, "app", "browser-helper.cjs")], {
  cwd: root, stdin: "ignore", stdout: "pipe", stderr: "pipe",
});
if (helperSmoke.exitCode !== 0) throw new Error(`Relocated Node browser helper failed: ${helperSmoke.stderr.toString()}`);

// The bundled MCP SDK and schemas list tools over stdio; no broker is contacted before a tool call.
const mcpHome = join(root, "mcp-state");
const mcp = Bun.spawn([...runtimeCommand, "mcp", "--broker-socket", defaultBrokerEndpoint(mcpHome)], {
  env: { ...process.env, WEB2HARNESS_HOME: mcpHome }, stdin: "pipe", stdout: "pipe", stderr: "pipe",
});
let mcpTools: unknown;
try {
  for (const message of [
    { jsonrpc: "2.0", id: 1, method: "initialize",
      params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "release-smoke", version: VERSION } } },
    { jsonrpc: "2.0", method: "notifications/initialized" },
    { jsonrpc: "2.0", id: 2, method: "tools/list" },
  ]) mcp.stdin.write(`${JSON.stringify(message)}\n`);
  await mcp.stdin.flush();
  const reader = mcp.stdout.getReader();
  const deadline = Date.now() + 10_000;
  let output = "";
  while (mcpTools === undefined) {
    const chunk = await Promise.race([reader.read(), Bun.sleep(Math.max(0, deadline - Date.now())).then(() => null)]);
    if (!chunk || chunk.done) break;
    output += new TextDecoder().decode(chunk.value);
    for (const line of output.split("\n").slice(0, -1)) {
      const reply = JSON.parse(line) as { id?: number; result?: { tools?: unknown } };
      if (reply.id === 2) mcpTools = reply.result?.tools ?? null;
    }
  }
} finally { mcp.kill(); await mcp.exited; }
if (!Array.isArray(mcpTools) || mcpTools.length === 0) {
  throw new Error(`Relocated MCP server did not list tools: ${await new Response(mcp.stderr).text()}`);
}

const appHome = join(root, "app-state");
const codexHome = join(root, "codex");
mkdirSync(join(appHome, "browser"), { recursive: true });
mkdirSync(codexHome, { recursive: true });
const portServer = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
const port = portServer.port;
portServer.stop();
const config = {
  version: 5,
  releaseVersion: VERSION,
  mode: "browser-only",
  host: "127.0.0.1",
  port,
  contextWindow: 256_000,
  appName: "Codex Native",
  browserHost: "managed-chrome",
  chromeExecutablePath: "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  storageStatePath: join(appHome, "browser", "storage-state.json"),
  brokerSocketPath: defaultBrokerEndpoint(appHome),
  headed: true,
  proAvailable: true,
  autoApproveToolCalls: false,
  controlToken: "release-smoke-control-token-0123456789abcdef",
  runtimeCommand,
  acknowledgedUnofficialAt: new Date().toISOString(),
};
writeFileSync(join(appHome, "config.json"), `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
writeFileSync(config.storageStatePath, "{}\n", { mode: 0o600 });

const env = { ...process.env, WEB2HARNESS_HOME: appHome, CODEX_HOME: codexHome };
const child = Bun.spawn([...runtimeCommand, "serve"], {
  env, stdout: Bun.file(join(root, "daemon.stdout.private.log")),
  stderr: Bun.file(join(root, "daemon.stderr.private.log")),
});
let stoppedGracefully = false;
try {
  const deadline = Date.now() + 10_000;
  let health: Response | undefined;
  while (Date.now() < deadline) {
    try {
      health = await fetch(`http://127.0.0.1:${port}/healthz`);
      if (health.ok) break;
    } catch {}
    await Bun.sleep(50);
  }
  if (!health?.ok) throw new Error("relocated daemon did not become healthy");
  const payload = await health.json() as Record<string, unknown>;
  if (payload.service !== "web2harness" || payload.mode !== "browser-only") {
    throw new Error(`unexpected health payload: ${JSON.stringify(payload)}`);
  }

  const unauthenticatedModels = await fetch(`http://127.0.0.1:${port}/v1/models`);
  const unauthenticatedModelsBody = await unauthenticatedModels.json() as { error?: { message?: string } };
  if (unauthenticatedModels.status !== 502
    || !unauthenticatedModelsBody.error?.message?.includes("incoming Bearer authorization")) {
    throw new Error(`native model passthrough did not fail closed without Codex auth: ${JSON.stringify(unauthenticatedModelsBody)}`);
  }
  const websocketNegotiation = await fetch(`http://127.0.0.1:${port}/v1/responses`);
  if (websocketNegotiation.status !== 426) {
    throw new Error(`Responses without upgrade did not return 426: HTTP ${websocketNegotiation.status}`);
  }
  // Exercise the packaged upgrade and shared validation, without a model/browser request.
  const socket = new WebSocket(`ws://127.0.0.1:${port}/v1/responses`);
  try {
    await new Promise<void>((resolveSocket, reject) => {
      const timer = setTimeout(() => reject(new Error("Packaged WebSocket smoke timed out")), 5_000);
      const fail = (error: Error) => { clearTimeout(timer); reject(error); };
      socket.onopen = () => socket.send(JSON.stringify({ type: "response.create", model: "chatgpt-web/not-enabled", input: "fixture" }));
      socket.onerror = () => fail(new Error("Packaged WebSocket failed"));
      socket.onmessage = event => {
        try {
          const payload = JSON.parse(String(event.data));
          if (payload.type !== "error" || payload.status !== 400) throw new Error("Packaged WebSocket bypassed shared request validation");
          clearTimeout(timer); resolveSocket();
        } catch (error) { fail(error instanceof Error ? error : new Error(String(error))); }
      };
    });
  } finally { socket.close(); }
  const invalid = await fetch(`http://127.0.0.1:${port}/v1/responses`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "chatgpt-web/not-enabled", input: "test", stream: false }),
  });
  if (invalid.status !== 400) throw new Error(`unsupported model did not fail closed: HTTP ${invalid.status}`);

  const unauthorizedDrain = await fetch(`http://127.0.0.1:${port}/admin/drain`, {
    method: "POST",
    headers: { authorization: "Bearer wrong-release-smoke-token" },
  });
  if (unauthorizedDrain.status !== 401) throw new Error(`lifecycle control accepted an invalid token: HTTP ${unauthorizedDrain.status}`);

  const drain = await fetch(`http://127.0.0.1:${port}/admin/drain`, {
    method: "POST",
    headers: { authorization: `Bearer ${config.controlToken}` },
  });
  const drainPayload = await drain.json() as Record<string, unknown>;
  if (!drain.ok || drainPayload.accepting_turns !== false
    || drainPayload.active_http_turns !== 0 || drainPayload.active_browser_turns !== 0) {
    throw new Error(`daemon did not acknowledge an idle authenticated drain: ${JSON.stringify(drainPayload)}`);
  }
  const rejectedWhileDraining = await fetch(`http://127.0.0.1:${port}/v1/responses`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "chatgpt-web/high", reasoning: { effort: "high" }, input: "test", stream: false }),
  });
  if (rejectedWhileDraining.status !== 503) {
    throw new Error(`daemon accepted a new turn while draining: HTTP ${rejectedWhileDraining.status}`);
  }
  const resume = await fetch(`http://127.0.0.1:${port}/admin/resume`, {
    method: "POST",
    headers: { authorization: `Bearer ${config.controlToken}` },
  });
  const resumePayload = await resume.json() as Record<string, unknown>;
  if (!resume.ok || resumePayload.accepting_turns !== true) {
    throw new Error(`daemon did not resume after the drain smoke: ${JSON.stringify(resumePayload)}`);
  }

  if (process.platform === "darwin") {
    const browser = Bun.spawnSync([...runtimeCommand, "browser", "check"], { env, stdout: "pipe", stderr: "pipe" });
    if (browser.exitCode !== 0) throw new Error(`relocated Playwright smoke failed: ${browser.stderr.toString()}`);
  }
  const finalDrain = await fetch(`http://127.0.0.1:${port}/admin/drain`, {
    method: "POST",
    headers: { authorization: `Bearer ${config.controlToken}` },
  });
  if (!finalDrain.ok) throw new Error(`relocated daemon refused final drain: HTTP ${finalDrain.status}`);
  const shutdown = await fetch(`http://127.0.0.1:${port}/admin/shutdown`, {
    method: "POST",
    headers: { authorization: `Bearer ${config.controlToken}` },
  });
  if (!shutdown.ok) throw new Error(`relocated daemon refused graceful shutdown: HTTP ${shutdown.status}`);
  await Promise.race([
    child.exited,
    Bun.sleep(10_000).then(() => { throw new Error("relocated daemon did not exit after graceful shutdown"); }),
  ]);
  stoppedGracefully = true;
  process.stdout.write("RELOCATABLE_RUNTIME_SMOKE_OK\n");
} finally {
  if (!stoppedGracefully) {
    child.kill("SIGTERM");
    await child.exited;
    console.error(`Preserved failed smoke evidence: ${root}`);
  }
  if (dirname(root) !== smokeParent || !basename(root).startsWith(".web2harness-release-smoke-")) {
    throw new Error("Refusing fixture cleanup outside the verified owned smoke directory");
  }
  if (stoppedGracefully) rmSync(root, { recursive: true, force: true });
}
