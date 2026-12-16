const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { packagedRuntimePaths } = require("../../electron/runtime/runtime-command.cjs");
const { linuxDesktopEntry, requireAutostartState } = require("../../electron/autostart.cjs");
const { CURRENT_CONFIG_VERSION } = require("../../shared/config-migration.cjs");
const {
  MAX_RESTARTS_PER_WINDOW,
  RuntimeSupervisor,
  managedTunnelConnectArgs,
  validateConfig,
} = require("../../electron/runtime/runtime-supervisor.cjs");

async function freePort() {
  return await new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close((error) => error ? reject(error) : resolve(address.port));
    });
  });
}

function recoveryFixture() {
  return new RuntimeSupervisor({ app: { getVersion: () => "fixture", isPackaged: false },
    logger: { info() {}, warn() {}, error() {} }, sourceRoot: __dirname, coreHome: __dirname,
    browserDescriptorPath: path.join(__dirname, "unused-fixture-descriptor.json") });
}

test("launcher tunnel command preserves explicit v2 and legacy v1 without fallback", async () => {
  const supervisor = recoveryFixture();
  const config = { browserInteractionMode: "automatic", brokerSocketPath: "fixture-broker", tunnel: {
    alias: "fixture", profileName: "fixture", profileDir: "fixture-profile", binaryPath: "fixture-client",
    tunnelId: "fixture-tunnel", runtimeKeyFile: "fixture-key",
  } };
  supervisor.runtimeCommand = args => ({ executable: process.execPath, args, cwd: __dirname });
  let command;
  supervisor.runTunnelCommand = async (_config, args) => {
    command = args[args.indexOf("--mcp-command") + 1];
    return { code: 0 };
  };
  await supervisor.runTunnelConnectCommand(config);
  assert.ok(command.includes('"web2harness-handoff-v1"'));
  await supervisor.runTunnelConnectCommand({ ...config, mcpHandoffProtocol: "web2harness-handoff-v2" });
  assert.ok(command.includes('"web2harness-handoff-v2"'));
  await assert.rejects(supervisor.runTunnelConnectCommand({ ...config, mcpHandoffProtocol: "latest" }), /Unsupported/);
});

test("daemon shutdown waits independently for every socket and browser cleanup owner", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1000 });
  t.mock.method(performance, "now", () => Date.now());
  const { EventEmitter } = require("node:events");
  const child = Object.assign(new EventEmitter(), { exitCode: null, signalCode: null, operationStageEvents: [] });
  const supervisor = recoveryFixture();
  let finished = false;
  const pending = supervisor.waitForChildExit("daemon", child).then(() => { finished = true; });
  for (const [id, stage, wait] of [[1, "websocket-close", 29999], [2, "websocket-close", 29999], [3, "cleanup", 119999], [4, "cleanup", 119999]]) {
    child.emit("operation-stage", { type: "stage", event: "begin", id, stage });
    t.mock.timers.tick(wait);
    assert.equal(finished, false);
    child.emit("operation-stage", { type: "stage", event: "end", id });
  }
  child.exitCode = 0;
  child.emit("exit", 0);
  await pending;
  assert.equal(finished, true);
  assert.equal(child.listenerCount("operation-stage"), 0);
});

test("a stuck daemon shutdown owner still expires and releases listeners", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { EventEmitter } = require("node:events");
  const child = Object.assign(new EventEmitter(), { exitCode: null, signalCode: null, operationStageEvents: [] });
  const pending = recoveryFixture().waitForChildExit("daemon", child);
  const rejected = assert.rejects(pending, /websocket-close stage timed out after 30000ms/);
  child.emit("operation-stage", { type: "stage", event: "begin", id: 1, stage: "websocket-close" });
  t.mock.timers.tick(30_000);
  await rejected;
  assert.deepEqual(child.eventNames(), []);
});

test("streamed shutdown verifies stale PID ownership and independent leaf completion", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1000 });
  t.mock.method(performance, "now", () => Date.now());
  let stream;
  const response = new Response(new ReadableStream({ start(controller) { stream = controller; } }));
  const send = message => stream.enqueue(new TextEncoder().encode(`${JSON.stringify(message)}\n`));
  const pending = recoveryFixture().readShutdownProgress(response, process.pid, new AbortController());
  const flush = () => new Promise(resolve => setImmediate(resolve));
  send({ type: "accepted", pid: process.pid });
  for (const [id, stage, elapsed] of [[1, "websocket-close", 29000], [2, "cleanup", 119000], [3, "cleanup", 119000]]) {
    send({ type: "stage", event: "begin", id, stage });
    await flush(); t.mock.timers.tick(elapsed);
    send({ type: "stage", event: "end", id });
    await flush();
  }
  send({ type: "result", status: "ok", pid: process.pid });
  assert.deepEqual(await pending, { status: "ok" });
  const wrongOwner = new Response(`${JSON.stringify({ type: "accepted", pid: process.pid + 1 })}\n`);
  await assert.rejects(recoveryFixture().readShutdownProgress(wrongOwner, process.pid, new AbortController()), /ownership is invalid/);
});

function failedShutdownFixture(t, records) {
  const { EventEmitter } = require("node:events");
  const supervisor = recoveryFixture();
  const child = Object.assign(new EventEmitter(), { pid: 424242, exitCode: null, signalCode: null });
  const config = { mode: "browser-only", host: "127.0.0.1", port: 1, controlToken: "fixture-control" };
  const actions = [], states = [];
  supervisor.daemon = child;
  supervisor.readConfig = () => config;
  supervisor.readState = () => null;
  supervisor.tryWriteState = (status, message) => { states.push({ status, message }); return true; };
  supervisor.clearState = () => actions.push("clear");
  // Even a still-responsive old daemon must not be resumed after a terminal result.
  supervisor.proxyHealth = async () => true;
  supervisor.acquireDrain = async () => { actions.push("drain"); return true; };
  supervisor.waitForProxy = async () => {};
  supervisor.waitForPortRelease = async () => {
    assert.notEqual(child.exitCode, null, "port release must follow owned child exit");
    actions.push("port-released");
  };
  supervisor.startDaemon = async () => {
    assert.notEqual(child.exitCode, null, "replacement must follow owned child exit");
    actions.push("start");
    supervisor.daemon = { pid: child.pid + 1, exitCode: null, signalCode: null };
  };
  // No real process is spawned, signalled, or probed by these lifecycle fixtures.
  t.mock.method(process, "kill", (_pid, signal) => { assert.equal(signal, 0); return true; });
  t.mock.method(globalThis, "fetch", async url => {
    const action = new URL(url).pathname.split("/").at(-1);
    actions.push(action);
    if (action === "resume") return Response.json({ status: "ok", accepting_turns: true });
    assert.equal(action, "shutdown");
    return new Response((records ?? [
      { type: "accepted", pid: child.pid },
      { type: "result", status: "failed", pid: child.pid },
    ]).map(record => JSON.stringify(record) + "\n").join(""), {
      headers: { "content-type": "application/x-ndjson" },
    });
  });
  child.once("exit", code => {
    actions.push(`exit:${code}`);
    supervisor.lastChildFailure.daemon = `daemon exited (${code})`;
    if (supervisor.daemon === child) supervisor.daemon = null;
  });
  const exit = (code = 1) => {
    if (child.exitCode !== null) return;
    child.exitCode = code;
    child.emit("exit", code, null);
  };
  return { supervisor, child, config, actions, states, exit };
}

test("failed shutdown waits for the owned child exit before restoring and preserves cleanup failure", async t => {
  const f = failedShutdownFixture(t);
  let finished = false;
  const result = f.supervisor.stopForSetup().catch(error => error).finally(() => { finished = true; });
  try {
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(finished, false, "terminal failure must not skip the process-exit stage");
    assert.deepEqual(f.actions, ["drain", "shutdown"]);
    assert.ok(f.child.listenerCount("exit") > 1);
    assert.equal(f.supervisor.expectedExits.has(f.child), true);
    f.exit();
    const error = await result;
    assert.match(error.message, /^Daemon shutdown cleanup failed/);
    assert.match(error.message, /daemon exited \(1\)/);
    assert.equal(error.cause.cause.message, "Daemon shutdown cleanup failed");
    assert.equal(error.cause.cause.pid, f.child.pid);
    assert.equal(f.actions.includes("resume"), false);
    assert.ok(f.actions.indexOf("start") > f.actions.indexOf("exit:1"));
    assert.equal(f.supervisor.daemon.pid, f.child.pid + 1);
    assert.deepEqual(f.states.at(-1), { status: "ready", message: error.message });
    assert.equal(f.child.listenerCount("exit"), 0);
    assert.equal(f.child.listenerCount("close"), 0);
  } finally {
    f.exit();
    await result;
  }
});

test("failed shutdown exit timeout stays failed and cannot resume or reuse the irreversible daemon", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = failedShutdownFixture(t);
  const result = f.supervisor.stopForSetup().catch(error => error);
  try {
    await new Promise(resolve => setImmediate(resolve));
    t.mock.timers.tick(30_000);
    const error = await result;
    assert.match(error.message, /^Daemon shutdown cleanup failed/);
    assert.match(error.message, /daemon did not stop within 30000ms/);
    assert.equal(f.supervisor.daemon, f.child);
    assert.equal(f.supervisor.expectedExits.has(f.child), true);
    assert.deepEqual(f.actions, ["drain", "shutdown"]);
    assert.equal(f.states.at(-1).status, "failed");
    await assert.rejects(RuntimeSupervisor.prototype.startDaemon.call(f.supervisor, f.config), /shutdown.*cannot be resumed/);
    assert.deepEqual(f.actions, ["drain", "shutdown"]);
    assert.equal(f.child.listenerCount("close"), 0);
  } finally {
    f.exit();
    await result;
  }
});

test("failed shutdown startup cleanup does not resume an already terminated daemon", async t => {
  const f = failedShutdownFixture(t);
  const result = f.supervisor.cleanupFailedStart(f.config).catch(error => error);
  try {
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(f.actions, ["drain", "shutdown"]);
    f.exit();
    const error = await result;
    assert.match(error.message, /^Daemon shutdown cleanup failed/);
    assert.match(error.message, /daemon exited \(1\)/);
    assert.equal(f.actions.includes("resume"), false);
    assert.equal(f.actions.includes("start"), false);
  } finally {
    f.exit();
    await result;
  }
});

test("failed shutdown preserves port release failure and refuses replacement", async t => {
  const f = failedShutdownFixture(t);
  f.supervisor.waitForPortRelease = async () => { throw new Error("fixture port still owned"); };
  const result = f.supervisor.stopForSetup().catch(error => error);
  try {
    await new Promise(resolve => setImmediate(resolve));
    f.exit();
    const error = await result;
    assert.match(error.message, /^Daemon shutdown cleanup failed/);
    assert.match(error.message, /daemon exited \(1\)/);
    assert.match(error.message, /fixture port still owned/);
    assert.equal(f.actions.includes("resume"), false);
    assert.equal(f.actions.includes("start"), false);
    assert.equal(f.states.at(-1).status, "failed");
  } finally {
    f.exit();
    await result;
  }
});

for (const [label, records, expected] of [
  ["mismatched acceptance", [{ type: "accepted", pid: 424243 }, { type: "result", status: "failed", pid: 424242 }], /ownership is invalid/],
  ["mismatched result", [{ type: "accepted", pid: 424242 }, { type: "result", status: "failed", pid: 424243 }], /ownership is invalid/],
  ["unknown status", [{ type: "accepted", pid: 424242 }, { type: "result", status: "unknown", pid: 424242 }], /status is invalid/],
  ["missing result", [{ type: "accepted", pid: 424242 }], /without completion evidence/],
]) test(`failed shutdown does not infer a terminal failure from ${label}`, async t => {
  const f = failedShutdownFixture(t, records);
  f.supervisor.waitForChildExit = async () => assert.fail("unverified terminal result cannot enter the exit stage");
  await assert.rejects(f.supervisor.shutdownDaemon(f.config), expected);
  assert.equal(f.supervisor.daemon, f.child);
  assert.deepEqual(f.actions, ["shutdown"]);
});

test("failed shutdown error text alone is not terminal ownership evidence", async t => {
  const f = failedShutdownFixture(t);
  const original = new Error("Daemon shutdown cleanup failed");
  f.supervisor.control = async () => { throw original; };
  f.supervisor.waitForChildExit = async () => assert.fail("ordinary errors must not enter the exit stage");
  await assert.rejects(f.supervisor.shutdownDaemon(f.config), error => error === original);
  assert.equal(f.supervisor.daemon, f.child);
});

for (const exitCode of [0, 1]) test(`terminal shutdown success still waits for exit and preserves exit code ${exitCode}`, async t => {
  const f = failedShutdownFixture(t, [
    { type: "accepted", pid: 424242 },
    { type: "result", status: "ok", pid: 424242 },
  ]);
  let finished = false;
  const result = f.supervisor.shutdownDaemon(f.config).catch(error => error).finally(() => { finished = true; });
  try {
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(finished, false);
    assert.deepEqual(f.actions, ["shutdown"]);
    f.exit(exitCode);
    const error = await result;
    if (exitCode === 0) assert.equal(error, undefined);
    else assert.match(error.message, /^daemon exited \(1\)$/);
    assert.deepEqual(f.actions, ["shutdown", `exit:${exitCode}`, "port-released"]);
    assert.equal(f.supervisor.daemon, null);
  } finally {
    f.exit(exitCode);
    await result;
  }
});

for (const status of [401, 403]) test(`daemon recovery cannot bypass a retained tunnel HTTP ${status} failure`, async () => {
  const supervisor = recoveryFixture(), config = { mode: "mcp-bridge" };
  supervisor.readConfig = () => config;
  supervisor.tunnel = { pid: null, managed: true };
  supervisor.tunnelHealthBaseUrl = "http://127.0.0.1:1";
  supervisor.lastChildFailure.tunnel = `Fixture HTTP ${status}`;
  supervisor.startDaemon = async () => { supervisor.daemon = { pid: 424242 }; };
  supervisor.waitForProxy = async () => {};
  supervisor.readTunnelHealth = async () => ({ ready: true, pid: null });
  let checks = 0, monitorStarts = 0;
  supervisor.probeTunnelMcpTransport = async () => { checks++; return { observed: true, ok: false, fatal: true, retryable: false, detail: `HTTP ${status}` }; };
  const states = [], operations = [];
  supervisor.tryWriteState = state => { states.push(state); return true; };
  supervisor.publishOperation = operation => operations.push(operation.status);
  supervisor.startTunnelMonitor = () => { monitorStarts++; };
  await assert.rejects(supervisor.recover("daemon"), error => error.retryable === false && error.message.includes(String(status)));
  assert.equal(checks, 1);
  assert.equal(monitorStarts, 0);
  assert.deepEqual(states, []);
  assert.equal(operations.includes("completed"), false);
  supervisor.probeTunnelMcpTransport = async () => ({ observed: true, ok: true });
  await supervisor.recover("daemon");
  assert.equal(monitorStarts, 1);
  assert.deepEqual(states, ["ready"]);
  assert.equal(operations.at(-1), "completed");
});

test("tunnel cleanup failure retains nonretryable authentication and stops scheduled recovery", async t => {
  const supervisor = recoveryFixture(), config = { mode: "mcp-bridge" };
  const cause = Object.assign(new Error("Fixture polling HTTP 401"), { retryable: false });
  supervisor.assertTunnelClientReady = () => {};
  supervisor.waitForKnownTunnelStatus = async () => ({ ready: true, pid: null });
  supervisor.waitForTunnelMcpTransport = async () => { throw cause; };
  supervisor.runTunnelStopCommand = async () => ({ code: 1, output: "Fixture stop failed" });
  let wrapped;
  await assert.rejects(supervisor.startTunnel(config), error => {
    wrapped = error;
    assert.ok(error instanceof AggregateError);
    assert.equal(error.cause, cause);
    assert.equal(error.errors[0], cause);
    assert.match(error.errors[1].message, /Fixture stop failed/);
    return error.retryable === false;
  });
  const states = [];
  let attempts = 0;
  supervisor.recover = async () => { attempts++; throw wrapped; };
  supervisor.tryWriteState = state => { states.push(state); return true; };
  t.mock.timers.enable({ apis: ["setTimeout"] });
  try {
    supervisor.scheduleRecovery("tunnel");
    t.mock.timers.tick(1000);
    await Promise.all([...supervisor.recoveryTasks]);
    t.mock.timers.tick(10000);
    assert.equal(attempts, 1);
    assert.deepEqual(states, ["failed"]);
    assert.equal(supervisor.restartTimers.tunnel, null);
  } finally { t.mock.timers.reset(); }
});

async function localHealthServer(statusForPath = () => 200, bodyForPath = () => "ok") {
  const server = http.createServer((request, response) => {
    response.writeHead(statusForPath(request.url || "/"));
    const body = bodyForPath(request.url || "/");
    response.end(request.url === "/metrics" && body === "ok"
      ? `commands_poll_last_successful_timestamp_seconds ${Math.floor(Date.now() / 1000)}\n`
      : body);
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    close: () => new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve())),
  };
}

function launcherConfig(descriptorPath, overrides = {}) {
  const root = path.dirname(descriptorPath);
  return {
    version: CURRENT_CONFIG_VERSION,
    releaseVersion: "0.2.0",
    mode: "native-tools",
    host: "127.0.0.1",
    port: 17841,
    contextWindow: 256_000,
    appName: "Codex Native",
    browserHost: "launcher",
    browserHostDescriptorPath: descriptorPath,
    chromeExecutablePath: process.execPath,
    storageStatePath: path.join(root, "storage-state.json"),
    brokerSocketPath: process.platform === "win32"
      ? "\\\\.\\pipe\\web2harness-runtime-supervisor-test"
      : path.join(root, "turn-broker.sock"),
    headed: true,
    extraHighAvailable: true, proAvailable: true,
    autoApproveToolCalls: false,
    controlToken: "runtime-supervisor-control-token-0123456789abcdef",
    runtimeCommand: [process.execPath],
    ...overrides,
  };
}

test("packaged runtime paths are native on Windows and Unix", () => {
  const windows = packagedRuntimePaths("C:\\Program Files\\Codex\\resources", "win32");
  assert.equal(path.basename(windows.executable), "bun.exe");
  assert.equal(path.basename(windows.entrypoint), "cli.js");

  const linux = packagedRuntimePaths("/opt/codex/resources", "linux");
  assert.equal(path.basename(linux.executable), "bun");
  assert.equal(path.basename(linux.entrypoint), "cli.js");
});

test("Linux autostart launches the durable AppImage invisibly", () => {
  const entry = linuxDesktopEntry(
    { getPath: () => "/tmp/transient-electron" },
    "/home/example/Applications/Web2Harness.AppImage",
  );
  assert.match(
    entry,
    /^Exec="\/home\/example\/Applications\/Web2Harness\.AppImage" --hidden$/m,
  );
  assert.doesNotMatch(entry, /APPIMAGE_EXTRACT_AND_RUN/);
  assert.match(entry, /^Terminal=false$/m);
  assert.match(entry, /^X-GNOME-Autostart-enabled=true$/m);
});

test("Linux autostart escapes desktop-entry field codes in executable paths", () => {
  const entry = linuxDesktopEntry(
    { getPath: () => "/tmp/transient-electron" },
    "/home/example/100% ready/Web2Harness.AppImage",
  );
  assert.match(entry, /"\/home\/example\/100%% ready\/Web2Harness\.AppImage" --hidden/);
});

test("Linux autostart follows the stable installer wrapper across app updates", () => {
  const previous = process.env.WEB2HARNESS_LAUNCHER_EXECUTABLE;
  process.env.WEB2HARNESS_LAUNCHER_EXECUTABLE = "/home/example/.local/bin/web2harness";
  try {
    const entry = linuxDesktopEntry({ getPath: () => "/tmp/versioned-appimage-mount" });
    assert.match(entry, /"\/home\/example\/\.local\/bin\/web2harness" --hidden/);
  } finally {
    if (previous === undefined) delete process.env.WEB2HARNESS_LAUNCHER_EXECUTABLE;
    else process.env.WEB2HARNESS_LAUNCHER_EXECUTABLE = previous;
  }
});

test("launcher autostart fails explicitly when the operating system rejects the requested state", () => {
  assert.deepEqual(
    requireAutostartState({ supported: true, enabled: true }, true),
    { supported: true, enabled: true },
  );
  assert.throws(
    () => requireAutostartState({ supported: true, enabled: false }, true),
    /did not enable launcher autostart/,
  );
});

test("launcher runtime ownership rejects a different browser descriptor", () => {
  assert.throws(
    () => validateConfig(launcherConfig("/one/launcher.json"), "/two/launcher.json"),
    /different launcher browser host/,
  );
});

test("launcher runtime ownership cannot cross production and DEV profiles", () => {
  const descriptorPath = path.join(os.tmpdir(), "launcher.json");
  const production = { ...launcherConfig(descriptorPath), solAvailable: true };
  const development = { ...production, purpose: "dev-harness", port: 27841 };
  assert.equal(validateConfig(production, descriptorPath, process.platform, "production"), production);
  assert.equal(validateConfig(development, descriptorPath, process.platform, "development"), development);
  assert.throws(
    () => validateConfig(development, descriptorPath, process.platform, "production"),
    /Production launcher refuses a DEV harness/,
  );
  assert.throws(
    () => validateConfig(production, descriptorPath, process.platform, "development"),
    /DEV launcher refuses a configuration/,
  );
  assert.throws(
    () => validateConfig({ ...production, subagentProtocol: "v0" }, descriptorPath),
    /invalid subagent protocol/,
  );
  assert.throws(
    () => validateConfig({ ...production, mcpHandoffProtocol: "latest" }, descriptorPath),
    /Unsupported MCP handoff protocol/,
  );
  assert.equal(validateConfig({ ...production, mcpHandoffProtocol: "web2harness-handoff-v2" }, descriptorPath).mcpHandoffProtocol,
    "web2harness-handoff-v2");
  assert.throws(
    () => validateConfig({ ...production, stallTimeoutSec: 0 }, descriptorPath),
    /invalid stallTimeoutSec/,
  );
  assert.equal(
    validateConfig({ ...production, stallTimeoutSec: 900 }, descriptorPath).stallTimeoutSec,
    900,
  );
  for (const enabled of [false, true]) {
    for (const browserInteractionMode of ["automatic", "manual"]) {
      assert.equal(validateConfig({ ...production, browserInteractionMode,
        experimentalFreshConversationPerTurn: enabled }, descriptorPath).experimentalFreshConversationPerTurn, enabled);
    }
  }
  for (const invalid of ["true", 1, null]) {
    assert.throws(() => validateConfig({ ...production,
      experimentalFreshConversationPerTurn: invalid }, descriptorPath), /invalid experimentalFreshConversationPerTurn/);
  }
});

test("DEV runtime supervises the same Responses daemon and tunnel as production", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "web2harness-dev-tunnel-supervisor-"));
  const descriptorPath = path.join(root, "runtime", "launcher-browser.json");
  fs.mkdirSync(path.dirname(descriptorPath), { recursive: true });
  const config = launcherConfig(descriptorPath, {
    releaseVersion: "0.2.0",
    purpose: "dev-harness",
    port: 27841,
    mode: "mcp-bridge",
    appName: "Codex Native2 DEV",
    tunnel: {
      binaryPath: path.join(root, "bin", "tunnel-client"),
      tunnelId: "tunnel_0123456789abcdef0123456789abcdef",
      runtimeKeyFile: path.join(root, "secrets", "runtime.key"),
      profileDir: path.join(root, "tunnel", "profiles"),
      profileName: "web2harness-dev",
      alias: "web2harness-dev",
    },
  });
  fs.writeFileSync(path.join(root, "config.json"), `${JSON.stringify(config)}\n`);
  let daemonStarts = 0;
  let proxyProbes = 0;
  let tunnelStarts = 0;
  const supervisor = new RuntimeSupervisor({
    app: { getVersion: () => "0.2.0", isPackaged: false },
    logger: { info() {}, warn() {}, error() {} },
    sourceRoot: root,
    coreHome: root,
    browserDescriptorPath: descriptorPath,
    launcherProfile: "development",
  });
  supervisor.proxyHealth = async () => {
    proxyProbes += 1;
    return Boolean(supervisor.daemon);
  };
  supervisor.startTunnel = async () => {
    tunnelStarts += 1;
    supervisor.tunnel = { pid: 123_456_789, exitCode: null, signalCode: null, managed: true };
  };
  supervisor.startDaemon = async () => {
    daemonStarts += 1;
    supervisor.daemon = { pid: 123_456_788, exitCode: null, signalCode: null };
  };
  supervisor.tunnelHealth = async () => true;
  try {
    const runtime = await supervisor.startConfigured();
    assert.equal(runtime.status, "ready");
    assert.equal(runtime.daemonPid, 123_456_788);
    assert.equal(runtime.tunnelPid, 123_456_789);
    assert.equal(tunnelStarts, 1);
    assert.equal(daemonStarts, 1);
    assert.equal(proxyProbes, 1);
    assert.equal(await supervisor.ownedRuntimeReady(config), true);
    const state = JSON.parse(fs.readFileSync(supervisor.statePath, "utf8"));
    assert.equal(state.daemonPid, 123_456_788);
    assert.equal(state.tunnelPid, 123_456_789);
  } finally {
    supervisor.tunnel = null;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("launcher runtime validation rejects a relative MCP Bridge executable before spawn", () => {
  const descriptorPath = path.join(os.tmpdir(), "launcher.json");
  assert.throws(() => validateConfig(launcherConfig(descriptorPath, {
    mode: "mcp-bridge",
    tunnel: {
      binaryPath: "tunnel-client",
      tunnelId: "tunnel_0123456789abcdef0123456789abcdef",
      runtimeKeyFile: path.join(os.tmpdir(), "runtime.key"),
      profileDir: path.join(os.tmpdir(), "profiles"),
      profileName: "web2harness",
      alias: "web2harness",
    },
  }), descriptorPath), /absolute tunnel\.binaryPath/);
});

test("launcher runtime validation accepts native Windows paths and a named pipe", () => {
  const descriptorPath = "C:\\Users\\Example\\AppData\\Local\\Web2Harness\\launcher-browser.json";
  const config = {
    version: CURRENT_CONFIG_VERSION,
    releaseVersion: "0.2.0",
    mode: "browser-only",
    host: "127.0.0.1",
    port: 17841,
    contextWindow: 256_000,
    appName: "Codex Native",
    browserHost: "launcher",
    browserHostDescriptorPath: descriptorPath.toLowerCase(),
    chromeExecutablePath: "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    storageStatePath: "C:\\Users\\Example\\AppData\\Local\\Web2Harness\\storage-state.json",
    brokerSocketPath: "\\\\.\\pipe\\web2harness-runtime-supervisor-test",
    headed: true,
    solAvailable: true,
    extraHighAvailable: true, proAvailable: true,
    autoApproveToolCalls: false,
    controlToken: "runtime-supervisor-control-token-0123456789abcdef",
    runtimeCommand: ["C:\\Users\\Example\\.web2harness\\runtime\\bun.exe"],
  };
  // An explicit current-schema browser-only selection remains reference-identical
  // (in-place defaults only).
  assert.equal(validateConfig(config, descriptorPath, "win32"), config);
});

test("launcher delegates long-lived tunnel supervision to native runtimes connect", () => {
  const config = launcherConfig("C:\\Users\\Example\\.web2harness\\runtime\\launcher-browser.json", {
    mode: "mcp-bridge",
    runtimeCommand: [
      "C:\\Users\\Example\\.web2harness\\versions\\0.2.0-win32-x64\\runtime\\bun.exe",
      "C:\\Users\\Example\\.web2harness\\versions\\0.2.0-win32-x64\\app\\cli.js",
    ],
    brokerSocketPath: "\\\\.\\pipe\\web2harness-example",
    tunnel: {
      binaryPath: "C:\\Users\\Example\\.web2harness\\bin\\tunnel-client.exe",
      tunnelId: "tunnel_0123456789abcdef0123456789abcdef",
      runtimeKeyFile: "C:\\Users\\Example\\.web2harness\\secrets\\tunnel-runtime.key",
      profileDir: "C:\\Users\\Example\\.web2harness\\tunnel\\profiles",
      profileName: "web2harness",
      alias: "web2harness",
    },
  });
  const invocation = {
    executable: "C:\\Program Files\\Web2Harness\\resources\\runtime\\bun.exe",
    args: [
      "C:\\Program Files\\Web2Harness\\resources\\runtime\\app\\cli.js",
      "mcp",
      "--broker-socket",
      config.brokerSocketPath,
    ],
    cwd: "C:\\Program Files\\Web2Harness\\resources\\runtime",
  };
  const args = managedTunnelConnectArgs(config, invocation);
  assert.deepEqual(args.slice(0, 4), [
    "runtimes", "connect", "--alias", "web2harness",
  ]);
  assert.equal(args.includes("run"), false);
  assert.equal(args.at(-1), "--json");
  assert.equal(args[args.indexOf("--mcp-command") + 1].includes("bun.exe"), true);
  assert.equal(args[args.indexOf("--mcp-command") + 1].includes("\\\\\\\\.\\\\pipe\\\\web2harness-example"), true);
  assert.equal(args[args.indexOf("--mcp-command") + 1].includes("versions"), false);
  assert.throws(
    () => managedTunnelConnectArgs(config),
    /requires an explicit runtime invocation/,
  );
});

test("launcher repairs its runtime before building the tunnel MCP command", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "web2harness-tunnel-runtime-"));
  const config = launcherConfig(path.join(root, "launcher-browser.json"), {
    mode: "mcp-bridge",
    runtimeCommand: [path.join(root, "versions", "stale", "runtime", "bun")],
    tunnel: {
      binaryPath: path.join(root, "bin", "tunnel-client"),
      tunnelId: "tunnel_0123456789abcdef0123456789abcdef",
      runtimeKeyFile: path.join(root, "secrets", "tunnel-runtime.key"),
      profileDir: path.join(root, "tunnel", "profiles"),
      profileName: "web2harness",
      alias: "web2harness",
    },
  });
  const repairedRuntime = path.join(root, "launcher-runtime");
  let runtimeRepairs = 0;
  let connectArgs;
  const supervisor = new RuntimeSupervisor({
    app: { getVersion: () => "0.2.0", isPackaged: true },
    logger: { info() {}, warn() {}, error() {} },
    sourceRoot: root,
    installedRuntimeRoot: path.join(root, "versions", "stale"),
    runtimeRootProvider: () => {
      runtimeRepairs += 1;
      return repairedRuntime;
    },
    coreHome: root,
    browserDescriptorPath: config.browserHostDescriptorPath,
    runtimeInvocationFactory: ({ installedRuntimeRoot, args }) => ({
      executable: path.join(installedRuntimeRoot, "runtime", "bun"),
      args: [path.join(installedRuntimeRoot, "app", "cli.js"), ...args],
      cwd: installedRuntimeRoot,
    }),
  });
  supervisor.runTunnelCommand = async (_config, args) => {
    connectArgs = args;
    return { code: 0, stdout: "", stderr: "", output: "" };
  };

  try {
    await supervisor.runTunnelConnectCommand(config);
    const command = connectArgs[connectArgs.indexOf("--mcp-command") + 1];
    const serializedRuntime = repairedRuntime.replaceAll("\\", "\\\\");
    assert.equal(runtimeRepairs, 1);
    assert.equal(command.includes(serializedRuntime), true);
    assert.equal(command.includes(`${path.sep}versions${path.sep}`), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("tunnel control failures preserve stderr even when stdout is also present", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "web2harness-tunnel-control-output-"));
  const supervisor = new RuntimeSupervisor({
    app: { getVersion: () => "0.2.0", isPackaged: false },
    logger: { info() {}, warn() {}, error() {} },
    sourceRoot: root,
    coreHome: root,
    browserDescriptorPath: path.join(root, "launcher.json"),
  });
  try {
    const result = await supervisor.runTunnelCommand({
      tunnel: {
        binaryPath: process.execPath,
        profileDir: root,
      },
    }, [
      "-e",
      "process.stdout.write('machine-readable output'); process.stderr.write('root failure'); process.exit(9)",
    ], 5_000, "Synthetic tunnel command");
    assert.equal(result.code, 9);
    assert.equal(result.stdout, "machine-readable output");
    assert.equal(result.stderr, "root failure");
    assert.equal(result.output, "root failure\nmachine-readable output");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("tunnel health diagnostics preserve the machine-readable readiness state", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "web2harness-tunnel-health-detail-"));
  const supervisor = new RuntimeSupervisor({
    app: { getVersion: () => "0.2.0", isPackaged: false },
    logger: { info() {}, warn() {}, error() {} },
    sourceRoot: root,
    coreHome: root,
    browserDescriptorPath: path.join(root, "launcher.json"),
  });
  let commandArgs;
  supervisor.runTunnelCommand = async (_config, args) => {
    commandArgs = args;
    return {
      code: 0,
      output: JSON.stringify({
        entries: [{
          alias: "web2harness",
          runtime_state: "stopped",
          classification: "stale_alias",
          live_runtime: { found: false },
        }],
      }),
    };
  };
  try {
    assert.deepEqual(await supervisor.readTunnelHealth({
      tunnel: { alias: "web2harness" },
    }), {
      ready: false,
      pid: null,
      state: "stopped",
      processRunning: false,
      healthy: false,
      absent: false,
      statusKnown: true,
      detail: "state=stopped; process_running=false; healthy=false; ready=false; classification=stale_alias; live_admin=false; pid=missing",
    });
    assert.deepEqual(commandArgs, ["runtimes", "cleanup", "--json"]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("tunnel failures surface a bounded summary instead of dumping the JSON payload into the UI", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "web2harness-tunnel-summary-"));
  const supervisor = new RuntimeSupervisor({
    app: { getVersion: () => "0.2.0", isPackaged: false },
    logger: { info() {}, warn() {}, error() {} },
    sourceRoot: root,
    coreHome: root,
    browserDescriptorPath: path.join(root, "launcher.json"),
  });
  const output = JSON.stringify({
    runtime_state: "stopped",
    process_running: false,
    healthy: false,
    ready: false,
    remote_error: "runtime principal cannot use the requested tunnel",
    launch_diagnostics: { log_tail: `old line\n${"x".repeat(4_000)}\nroot failure` },
  });
  supervisor.runTunnelCommand = async () => ({
    code: 2,
    stdout: output,
    stderr: "",
    output,
  });
  try {
    const health = await supervisor.readTunnelHealth({
      tunnel: { alias: "web2harness" },
    });
    assert.match(health.detail, /state=stopped/);
    assert.match(health.detail, /runtime principal cannot use/);
    assert.doesNotMatch(health.detail, /"launch_diagnostics"/);
    assert.equal(health.detail.length <= 1_200, true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("tunnel readiness preserves a native managed process identity when one is reported", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "web2harness-tunnel-health-pid-"));
  const supervisor = new RuntimeSupervisor({
    app: { getVersion: () => "0.2.0", isPackaged: false },
    logger: { info() {}, warn() {}, error() {} },
    sourceRoot: root,
    coreHome: root,
    browserDescriptorPath: path.join(root, "launcher.json"),
  });
  supervisor.runTunnelCommand = async () => ({
    code: 0,
    output: JSON.stringify({
      entries: [{
        alias: "web2harness",
        runtime_state: "ready",
        classification: "active_runtime",
        live_runtime: {
          found: true,
          base_url: "http://127.0.0.1:12345",
          system: { pid: 123_456_779 },
        },
      }],
    }),
  });
  try {
    assert.deepEqual(await supervisor.readTunnelHealth({
      tunnel: { alias: "web2harness" },
    }), {
      ready: true,
      pid: 123_456_779,
      state: "ready",
      processRunning: true,
      healthy: true,
      absent: false,
      statusKnown: true,
      detail: "state=ready; process_running=true; healthy=true; ready=true; classification=active_runtime; live_admin=true; pid=123456779",
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("steady tunnel monitoring uses the runtime local health endpoints without a control-plane status lookup", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "web2harness-local-tunnel-health-"));
  const health = await localHealthServer(() => 200, pathname => pathname.startsWith("/api/logs")
    ? JSON.stringify({ events: [] }) : "ok");
  const supervisor = new RuntimeSupervisor({
    app: { getVersion: () => "0.2.0", isPackaged: false },
    logger: { info() {}, warn() {}, error() {} },
    sourceRoot: root,
    coreHome: root,
    browserDescriptorPath: path.join(root, "launcher.json"),
  });
  supervisor.tunnel = { pid: process.pid, managed: true };
  supervisor.tunnelHealthBaseUrl = health.baseUrl;
  supervisor.readTunnelHealth = async () => {
    throw new Error("control-plane lookup must not run for a healthy local runtime");
  };
  try {
    const observation = await supervisor.observeTunnelForMonitor({ tunnel: {} });
    assert.equal(observation.ready, true);
    assert.equal(observation.statusKnown, true);
    assert.match(observation.detail, /healthz returned HTTP 200/);
    assert.match(observation.detail, /readyz returned HTTP 200/);
  } finally {
    await health.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("an unavailable local probe plus a stalled native status is unknown, not proof that the tunnel died", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "web2harness-unknown-tunnel-health-"));
  const port = await freePort();
  const supervisor = new RuntimeSupervisor({
    app: { getVersion: () => "0.2.0", isPackaged: false },
    logger: { info() {}, warn() {}, error() {} },
    sourceRoot: root,
    coreHome: root,
    browserDescriptorPath: path.join(root, "launcher.json"),
  });
  supervisor.tunnelHealthBaseUrl = `http://127.0.0.1:${port}`;
  supervisor.readTunnelHealth = async () => {
    throw new Error("Tunnel health probe timed out after 5000ms");
  };
  try {
    const observation = await supervisor.observeTunnelForMonitor({ tunnel: {} });
    assert.equal(observation.ready, false);
    assert.equal(observation.statusKnown, false);
    assert.match(observation.detail, /native status unavailable/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("an explicit local readiness failure remains actionable tunnel evidence", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "web2harness-degraded-tunnel-health-"));
  const health = await localHealthServer(pathname => pathname === "/readyz" ? 503 : 200);
  const supervisor = new RuntimeSupervisor({
    app: { getVersion: () => "0.2.0", isPackaged: false },
    logger: { info() {}, warn() {}, error() {} },
    sourceRoot: root,
    coreHome: root,
    browserDescriptorPath: path.join(root, "launcher.json"),
  });
  supervisor.tunnelHealthBaseUrl = health.baseUrl;
  try {
    const observation = await supervisor.readLocalTunnelHealth();
    assert.equal(observation.ready, false);
    assert.equal(observation.statusKnown, true);
    assert.equal(observation.state, "degraded");
    assert.match(observation.detail, /readyz returned HTTP 503/);
  } finally {
    await health.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("recent internal MCP transport failures override false-green tunnel readiness", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "web2harness-tunnel-mcp-degraded-"));
  const health = await localHealthServer(
    () => 200,
    pathname => pathname.startsWith("/api/logs")
      ? JSON.stringify({
        events: [{
          time: new Date().toISOString(),
          level: "WARN",
          message: "dispatcher received MCP upstream error; posted error response to control plane",
          attrs: {
            failure_source: "client_internal",
            status_code: 502,
            upstream_response_received: false,
            rpc_method: "initialize",
          },
        }],
      })
      : "ok",
  );
  const supervisor = new RuntimeSupervisor({
    app: { getVersion: () => "0.2.0", isPackaged: false },
    logger: { info() {}, warn() {}, error() {} },
    sourceRoot: root,
    coreHome: root,
    browserDescriptorPath: path.join(root, "launcher.json"),
  });
  supervisor.tunnel = { pid: process.pid, managed: true };
  supervisor.tunnelHealthBaseUrl = health.baseUrl;
  try {
    const observation = await supervisor.readLocalTunnelHealth();
    assert.equal(observation.ready, false);
    assert.equal(observation.statusKnown, true);
    assert.equal(observation.fatal, true);
    assert.match(observation.detail, /MCP transport returned internal HTTP 502/);
  } finally {
    await health.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("ready inventory cannot replace missing MCP evidence, and local evidence restores readiness", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "web2harness-tunnel-evidence-"));
  let diagnosticsAvailable = false;
  const health = await localHealthServer(
    pathname => pathname.startsWith("/api/logs") && !diagnosticsAvailable ? 503 : 200,
    pathname => pathname.startsWith("/api/logs") ? JSON.stringify({ events: [] }) : "ok",
  );
  const supervisor = new RuntimeSupervisor({
    app: { getVersion: () => "0.2.0", isPackaged: false },
    logger: { info() {}, warn() {}, error() {} },
    sourceRoot: root, coreHome: root, browserDescriptorPath: path.join(root, "launcher.json"),
  });
  let inventoryReads = 0;
  let stopped = false;
  supervisor.readTunnelHealth = async () => {
    inventoryReads += 1;
    return { ready: !stopped, statusKnown: true, state: stopped ? "stopped" : "ready",
      processRunning: !stopped, detail: "native inventory" };
  };
  try {
    // This inventory shape is observed on both real managed profiles: ready without a URL.
    const missing = await supervisor.observeTunnelForMonitor({ tunnel: {} });
    assert.equal(missing.ready, false);
    assert.equal(missing.statusKnown, false);
    assert.equal(missing.fatal, false);
    supervisor.tunnelHealthBaseUrl = health.baseUrl;
    const unavailable = await supervisor.observeTunnelForMonitor({ tunnel: {} });
    assert.equal(unavailable.ready, false);
    assert.equal(unavailable.statusKnown, false);
    assert.equal(unavailable.fatal, false, "unreadable diagnostics are not proof of a broken dispatcher");
    diagnosticsAvailable = true;
    const restored = await supervisor.observeTunnelForMonitor({ tunnel: {} });
    assert.equal(restored.ready, true);
    assert.equal(restored.statusKnown, true);
    assert.equal(inventoryReads, 2, "healthy local monitoring needs no inventory lookup");
    diagnosticsAvailable = false;
    stopped = true;
    const absent = await supervisor.observeTunnelForMonitor({ tunnel: {} });
    assert.equal(absent.ready, false);
    assert.equal(absent.statusKnown, true);
    assert.equal(absent.state, "stopped");
  } finally {
    await health.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("invalid tunnel authentication overrides green probes and disables monitor recovery without losing ownership", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "web2harness-tunnel-auth-"));
  const health = await localHealthServer(() => 200, route => route.startsWith("/api/logs")
    ? JSON.stringify({ events: [{ time: new Date().toISOString(), message: "poll failed; backing off",
      attrs: { status_code: 401, error_code: "token_invalidated", error_message: "sk-mustnotappearintheoutput" } }] })
    : route === "/metrics" ? "commands_poll_last_successful_timestamp_seconds 0\n" : "ok");
  const supervisor = new RuntimeSupervisor({ app: { getVersion: () => "0.2.0", isPackaged: false },
    logger: { info() {}, warn() {}, error() {} }, sourceRoot: root, coreHome: root,
    browserDescriptorPath: path.join(root, "launcher.json") });
  supervisor.tunnelHealthBaseUrl = health.baseUrl;
  const owned = supervisor.tunnel = { pid: process.pid, managed: true };
  try {
    const observation = await supervisor.readLocalTunnelHealth();
    assert.equal(observation.ready, false);
    assert.equal(observation.retryable, false);
    assert.equal(observation.fatal, true);
    assert.match(observation.detail, /401.*token_invalidated/);
    assert.doesNotMatch(observation.detail, /sk-mustnot/);
    await assert.rejects(supervisor.waitForTunnelMcpTransport({}), error => error.retryable === false);
    supervisor.observeTunnelForMonitor = async () => observation;
    const states = [], recoveries = [];
    supervisor.tryWriteState = state => { states.push(state); return true; };
    supervisor.scheduleRecovery = name => recoveries.push(name);
    t.mock.timers.enable({ apis: ["setInterval"] });
    supervisor.startTunnelMonitor({});
    t.mock.timers.tick(10_000);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(states, ["failed"]);
    assert.deepEqual(recoveries, []);
    assert.equal(supervisor.tunnel, owned);
    assert.equal(supervisor.tunnelMonitorTimer, null);
  } finally {
    supervisor.stopTunnelMonitor();
    t.mock.timers.reset();
    await health.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("tunnel readiness accepts the official tmux status without inventing a PID", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "web2harness-tunnel-health-tmux-"));
  const supervisor = new RuntimeSupervisor({
    app: { getVersion: () => "0.2.0", isPackaged: false },
    logger: { info() {}, warn() {}, error() {} },
    sourceRoot: root,
    coreHome: root,
    browserDescriptorPath: path.join(root, "launcher.json"),
  });
  supervisor.runTunnelCommand = async () => ({
    code: 0,
    output: JSON.stringify({
      entries: [{
        alias: "web2harness",
        runtime_state: "ready",
        classification: "active_runtime",
        live_runtime: { found: true, base_url: "http://127.0.0.1:12345" },
      }],
    }),
  });
  try {
    const health = await supervisor.readTunnelHealth({
      tunnel: { alias: "web2harness" },
    });
    assert.equal(health.ready, true);
    assert.equal(health.pid, null);
    // This asserts the official readiness shape, not a one-millisecond scheduler deadline.
    await supervisor.waitForTunnel({ tunnel: { alias: "web2harness" } }, 1_000);
    assert.equal(supervisor.tunnel?.managed, true);
    assert.equal(supervisor.tunnel?.pid, null);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a clean machine reports the official unknown-alias status as an absent runtime", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "web2harness-tunnel-absent-"));
  const supervisor = new RuntimeSupervisor({
    app: { getVersion: () => "0.2.0", isPackaged: false },
    logger: { info() {}, warn() {}, error() {} },
    sourceRoot: root,
    coreHome: root,
    browserDescriptorPath: path.join(root, "launcher.json"),
  });
  supervisor.runTunnelCommand = async () => ({
    code: 0,
    output: JSON.stringify({ entries: [] }),
  });
  try {
    const health = await supervisor.readTunnelHealth({
      tunnel: { alias: "web2harness" },
    });
    assert.equal(health.ready, false);
    assert.equal(health.absent, true);
    assert.equal(health.statusKnown, true);
    assert.equal(health.pid, null);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("managed startup fails immediately when native status reports a stopped runtime", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "web2harness-tunnel-stopped-start-"));
  const supervisor = new RuntimeSupervisor({
    app: { getVersion: () => "0.2.0", isPackaged: false },
    logger: { info() {}, warn() {}, error() {} },
    sourceRoot: root,
    coreHome: root,
    browserDescriptorPath: path.join(root, "launcher.json"),
  });
  supervisor.readTunnelHealth = async () => ({
    ready: false,
    pid: null,
    state: "stopped",
    processRunning: false,
    healthy: false,
    absent: false,
    detail: "state=stopped; process_running=false",
  });
  try {
    await assert.rejects(
      supervisor.waitForTunnel({ tunnel: {} }, 120_000),
      /stopped during startup/,
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("launcher adopts a healthy native managed tunnel without spawning a foreground wrapper", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "web2harness-managed-tunnel-adopt-"));
  const health = await localHealthServer(() => 200, pathname => pathname.startsWith("/api/logs")
    ? JSON.stringify({ events: [] }) : "ok");
  const binaryPath = path.join(root, "tunnel-client");
  const runtimeKeyFile = path.join(root, "runtime.key");
  const profileDir = path.join(root, "profiles");
  fs.mkdirSync(profileDir, { recursive: true });
  fs.writeFileSync(binaryPath, "binary");
  fs.writeFileSync(runtimeKeyFile, "runtime-key");
  fs.writeFileSync(path.join(profileDir, "web2harness.yaml"), "profile");
  const supervisor = new RuntimeSupervisor({
    app: { getVersion: () => "0.2.0", isPackaged: false },
    logger: { info() {}, warn() {}, error() {} },
    sourceRoot: root,
    coreHome: root,
    browserDescriptorPath: path.join(root, "launcher.json"),
  });
  let connects = 0;
  let monitors = 0;
  supervisor.tunnelHealthBaseUrl = "http://127.0.0.1:1";
  supervisor.readTunnelHealth = async () => ({
    ready: true,
    pid: process.pid,
    statusKnown: true,
    detail: "ready",
  });
  supervisor.runTunnelConnectCommand = async () => {
    connects += 1;
    return { code: 0, output: "{}" };
  };
  const healthFile = path.join(root, "health.url");
  fs.writeFileSync(healthFile, health.baseUrl);
  supervisor.runTunnelCommand = async () => ({ code: 0,
    output: JSON.stringify({ aliases: [{ alias: "web2harness", health_url_file: healthFile }] }) });
  supervisor.startTunnelMonitor = () => { monitors += 1; };
  try {
    await supervisor.startTunnel({
      mode: "mcp-bridge",
      tunnel: {
        alias: "web2harness",
        binaryPath,
        runtimeKeyFile,
        profileDir,
        profileName: "web2harness",
      },
    });
    assert.equal(connects, 0);
    assert.equal(monitors, 1);
    assert.equal(supervisor.tunnel?.pid, process.pid);
    assert.equal(supervisor.tunnel?.managed, true);
    assert.equal(supervisor.tunnelHealthBaseUrl, health.baseUrl, "adoption cannot inherit a stale endpoint");
    assert.equal((await supervisor.readLocalTunnelHealth()).ready, true);
  } finally {
    await health.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("first launcher tunnel startup creates its missing profile and keeps the verified runtime alive", {
  skip: process.platform === "win32", // Executable manager fixture uses a Unix shebang.
}, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "web2harness-first-tunnel-"));
  const health = await localHealthServer(() => 200, pathname => pathname.startsWith("/api/logs")
    ? JSON.stringify({ events: [] }) : "ok");
  const profileDir = path.join(root, "profiles");
  const profile = path.join(profileDir, "first-setup.yaml");
  const binaryPath = path.join(root, "tunnel-client");
  const runtimeKeyFile = path.join(root, "runtime.key");
  const eventPath = path.join(root, "commands.jsonl");
  fs.writeFileSync(binaryPath, `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
const profile = ${JSON.stringify(profile)};
fs.appendFileSync(${JSON.stringify(eventPath)}, JSON.stringify(args) + "\\n");
if (args[1] === "connect") {
  fs.writeFileSync(profile, "native manager profile fixture");
  console.log("{}");
} else if (args[1] === "stop") {
  if (fs.existsSync(profile)) {
    console.error("refusing a stop after successful startup");
    process.exitCode = 1;
  } else {
    console.error("runtime alias not found");
    process.exitCode = 1;
  }
} else if (args[1] === "cleanup") {
  console.log(JSON.stringify({ entries: fs.existsSync(profile) ? [{
    alias: "first-setup", runtime_state: "ready",
    live_runtime: { base_url: ${JSON.stringify(health.baseUrl)}, system: { pid: ${process.pid} } }
  }] : [] }));
} else process.exitCode = 2;
`, { mode: 0o700 });
  fs.writeFileSync(runtimeKeyFile, "fixture");
  const supervisor = new RuntimeSupervisor({
    app: { getVersion: () => "0.2.0", isPackaged: false },
    logger: { info() {}, warn() {}, error() {} },
    sourceRoot: root, coreHome: root, browserDescriptorPath: path.join(root, "launcher.json"),
  });
  let monitored = false;
  const config = { mode: "mcp-bridge", brokerSocketPath: path.join(root, "broker.sock"), tunnel: {
    binaryPath, runtimeKeyFile, profileDir, profileName: "first-setup", alias: "first-setup",
    tunnelId: `tunnel_${"a".repeat(32)}`,
  } };
  supervisor.startTunnelMonitor = () => { monitored = true; };
  try {
    await supervisor.startTunnel(config);
    const commands = fs.readFileSync(eventPath, "utf8").trim().split("\n").map(line => JSON.parse(line));
    assert.deepEqual(commands.map(args => args[1]), ["cleanup", "stop", "connect", "cleanup"]);
    assert.equal(monitored, true);
    assert.equal(fs.existsSync(profile), true);
    assert.equal(supervisor.tunnel?.pid, process.pid);
    assert.equal((await supervisor.readLocalTunnelHealth()).ready, true);
  } finally {
    await health.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

for (const existingReady of [true, false]) {
  test(`a ${existingReady ? "previously running" : "newly connected"} tunnel cannot start monitoring before MCP verification`, async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "web2harness-tunnel-start-proof-"));
    const health = await localHealthServer(() => 200, pathname => pathname.startsWith("/api/logs")
      ? JSON.stringify({ events: [{ time: new Date().toISOString(),
        message: "dispatcher received MCP upstream error; posted error response to control plane",
        attrs: { failure_source: "client_internal", status_code: 502, upstream_response_received: false, rpc_method: "tools/call" },
      }] }) : "ok");
    const supervisor = new RuntimeSupervisor({
      app: { getVersion: () => "0.2.0", isPackaged: false },
      logger: { info() {}, warn() {}, error() {} },
      sourceRoot: root, coreHome: root, browserDescriptorPath: path.join(root, "launcher.json"),
    });
    let connected = existingReady;
    let monitoring = false;
    const config = { mode: "mcp-bridge", tunnel: { alias: "owned-test" } };
    supervisor.assertTunnelClientReady = () => {};
    supervisor.readTunnelHealth = async () => ({ ready: connected, statusKnown: true,
      state: connected ? "ready" : "stopped", processRunning: connected, pid: null });
    const healthFile = path.join(root, "health.url");
    fs.writeFileSync(healthFile, health.baseUrl);
    supervisor.runTunnelCommand = async () => ({ code: 0,
      output: JSON.stringify({ aliases: [{ alias: "owned-test", health_url_file: healthFile }] }) });
    supervisor.runTunnelConnectCommand = async () => { connected = true; return { code: 0 }; };
    supervisor.runTunnelStopCommand = async () => { connected = false; return { code: 0 }; };
    supervisor.waitForTunnelStopped = async () => { assert.equal(connected, false); };
    supervisor.startTunnelMonitor = () => { monitoring = true; };
    try {
      await assert.rejects(supervisor.startTunnel(config), /MCP transport is unhealthy/);
      assert.equal(monitoring, false);
      assert.equal(connected, false, "failed startup must complete its existing cleanup");
      assert.equal(supervisor.tunnel, null);
    } finally {
      await health.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
}

test("tunnel recovery replaces a false-green managed runtime and proves the fresh MCP transport", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "web2harness-managed-tunnel-recovery-"));
  const binaryPath = path.join(root, "tunnel-client");
  const runtimeKeyFile = path.join(root, "runtime.key");
  const profileDir = path.join(root, "profiles");
  fs.mkdirSync(profileDir, { recursive: true });
  fs.writeFileSync(binaryPath, "binary");
  fs.writeFileSync(runtimeKeyFile, "runtime-key");
  fs.writeFileSync(path.join(profileDir, "web2harness.yaml"), "profile");
  const config = {
    mode: "mcp-bridge",
    tunnel: {
      binaryPath,
      runtimeKeyFile,
      profileDir,
      profileName: "web2harness",
    },
  };
  const supervisor = new RuntimeSupervisor({
    app: { getVersion: () => "0.2.0", isPackaged: false },
    logger: { info() {}, warn() {}, error() {} },
    sourceRoot: root,
    coreHome: root,
    browserDescriptorPath: path.join(root, "launcher.json"),
    launcherProfile: "development",
  });
  const events = [];
  let reads = 0;
  supervisor.readConfig = () => config;
  supervisor.readTunnelHealth = async () => {
    reads += 1;
    return {
      ready: true,
      pid: reads === 1 ? 123_456_778 : 123_456_779,
      statusKnown: true,
      detail: "ready",
    };
  };
  supervisor.runTunnelStopCommand = async () => {
    events.push("stop");
    return { code: 0, output: "{}" };
  };
  supervisor.waitForTunnelStopped = async () => {
    events.push("stopped");
  };
  supervisor.runTunnelConnectCommand = async () => {
    events.push("connect");
    return { code: 0, output: "{}" };
  };
  supervisor.waitForTunnelMcpTransport = async () => {
    events.push("mcp");
  };
  supervisor.startTunnelMonitor = () => { events.push("monitor"); };
  supervisor.daemon = { pid: 123_456_780 };
  supervisor.waitForProxy = async () => { events.push("proxy"); };
  supervisor.tryWriteState = () => true;
  try {
    await supervisor.recover("tunnel");
    assert.deepEqual(events, [
      "stop",
      "stopped",
      "connect",
      "mcp",
      "monitor",
      "proxy",
    ]);
    assert.equal(supervisor.tunnel?.pid, 123_456_779);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("fresh tunnel recovery discovers its official loopback diagnostics before probing MCP", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "web2harness-tunnel-health-discovery-"));
  const supervisor = new RuntimeSupervisor({
    app: { getVersion: () => "0.2.0", isPackaged: false },
    logger: { info() {}, warn() {}, error() {} },
    sourceRoot: root,
    coreHome: root,
    browserDescriptorPath: path.join(root, "launcher.json"),
  });
  const config = {
    tunnel: {
      alias: "web2harness",
      binaryPath: path.join(root, "tunnel-client"),
      profileDir: root,
    },
  };
  const commands = [];
  const healthFile = path.join(root, "health.url");
  fs.writeFileSync(healthFile, "http://127.0.0.1:43127\n");
  supervisor.runTunnelCommand = async (_config, args) => {
    commands.push(args);
    return {
      code: 0,
      output: JSON.stringify({
        aliases: [{ alias: "web2harness", health_url_file: healthFile }],
      }),
    };
  };
  supervisor.probeTunnelMcpTransport = async () => ({
    observed: true,
    ok: true,
    fatal: false,
    detail: "MCP transport has no recent internal failures",
  });
  try {
    await supervisor.waitForTunnelMcpTransport(config, 25);
    assert.equal(supervisor.tunnelHealthBaseUrl, "http://127.0.0.1:43127");
    assert.deepEqual(commands, [["runtimes", "list", "--json"]]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("tunnel diagnostics discovery rejects a non-loopback endpoint", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "web2harness-tunnel-health-nonlocal-"));
  const supervisor = new RuntimeSupervisor({
    app: { getVersion: () => "0.2.0", isPackaged: false },
    logger: { info() {}, warn() {}, error() {} },
    sourceRoot: root,
    coreHome: root,
    browserDescriptorPath: path.join(root, "launcher.json"),
  });
  const healthFile = path.join(root, "health.url");
  fs.writeFileSync(healthFile, "https://example.com/healthz\n");
  supervisor.runTunnelCommand = async () => ({
    code: 0,
    output: JSON.stringify({ aliases: [{ alias: "web2harness", health_url_file: healthFile }] }),
  });
  try {
    await assert.rejects(
      supervisor.discoverTunnelHealthBaseUrl({
        tunnel: { alias: "web2harness", binaryPath: path.join(root, "tunnel-client"), profileDir: root },
      }),
      /no verified loopback endpoint/,
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("launcher stops an unhealthy managed runtime before reconnecting the alias", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "web2harness-managed-tunnel-reconnect-"));
  const binaryPath = path.join(root, "tunnel-client");
  const runtimeKeyFile = path.join(root, "runtime.key");
  const profileDir = path.join(root, "profiles");
  fs.mkdirSync(profileDir, { recursive: true });
  fs.writeFileSync(binaryPath, "binary");
  fs.writeFileSync(runtimeKeyFile, "runtime-key");
  fs.writeFileSync(path.join(profileDir, "web2harness.yaml"), "profile");
  const supervisor = new RuntimeSupervisor({
    app: { getVersion: () => "0.2.0", isPackaged: false },
    logger: { info() {}, warn() {}, error() {} },
    sourceRoot: root,
    coreHome: root,
    browserDescriptorPath: path.join(root, "launcher.json"),
  });
  const events = [];
  let reads = 0;
  supervisor.readTunnelHealth = async () => {
    reads += 1;
    return reads === 1
      ? { ready: false, pid: 123_456_777, statusKnown: true, detail: "state=degraded" }
      : { ready: true, pid: 123_456_776, statusKnown: true, detail: "state=ready" };
  };
  supervisor.runTunnelStopCommand = async () => {
    events.push("stop");
    return { code: 0, output: "{}" };
  };
  supervisor.waitForTunnelStopped = async () => {
    events.push("stopped");
  };
  supervisor.runTunnelConnectCommand = async () => {
    events.push("connect");
    return { code: 0, output: "{}" };
  };
  supervisor.waitForTunnelMcpTransport = async () => { events.push("mcp"); };
  supervisor.startTunnelMonitor = () => { events.push("monitor"); };
  try {
    await supervisor.startTunnel({
      mode: "mcp-bridge",
      tunnel: {
        binaryPath,
        runtimeKeyFile,
        profileDir,
        profileName: "web2harness",
      },
    });
    assert.deepEqual(events, [
      "stop",
      "stopped",
      "connect",
      "mcp",
      "monitor",
    ]);
    assert.equal(supervisor.tunnel?.pid, 123_456_776);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("failed tunnel startup accepts an absent alias only after its recorded process has exited", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "web2harness-tunnel-dead-cleanup-"));
  const binaryPath = path.join(root, "tunnel-client");
  const runtimeKeyFile = path.join(root, "runtime.key");
  fs.writeFileSync(binaryPath, "binary");
  fs.writeFileSync(runtimeKeyFile, "runtime-key");
  const supervisor = new RuntimeSupervisor({
    app: { getVersion: () => "0.2.0", isPackaged: false },
    logger: { info() {}, warn() {}, error() {} },
    sourceRoot: root,
    coreHome: root,
    browserDescriptorPath: path.join(root, "launcher.json"),
  });
  supervisor.waitForKnownTunnelStatus = async () => ({
    ready: false,
    pid: null,
    state: undefined,
    processRunning: undefined,
    healthy: undefined,
    absent: true,
    statusKnown: true,
    detail: "alias is not known",
  });
  supervisor.runTunnelStopCommand = async () => ({
    code: 1,
    stdout: "",
    stderr: "alias web2harness is not known",
    output: "alias web2harness is not known",
  });
  supervisor.runTunnelConnectCommand = async () => {
    supervisor.tunnel = {
      pid: 999_999_999,
      exitCode: null,
      signalCode: null,
      managed: true,
    };
    throw new Error("synthetic connect failure");
  };
  try {
    await assert.rejects(
      supervisor.startTunnel({
        mode: "mcp-bridge",
        runtimeCommand: [process.execPath],
        brokerSocketPath: path.join(root, "broker.sock"),
        tunnel: {
          binaryPath,
          runtimeKeyFile,
          profileDir: root,
          profileName: "web2harness",
          alias: "web2harness",
          tunnelId: "tunnel_0123456789abcdef0123456789abcdef",
        },
      }),
      (error) => {
        assert.match(error.message, /synthetic connect failure/);
        assert.doesNotMatch(error.message, /startup cleanup failed/);
        return true;
      },
    );
    assert.equal(supervisor.tunnel, null);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("graceful tunnel stop uses the native status contract instead of killing a recorded PID", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "web2harness-tunnel-wrapper-stop-"));
  const supervisor = new RuntimeSupervisor({
    app: { getVersion: () => "0.2.0", isPackaged: false },
    logger: { info() {}, warn() {}, error() {} },
    sourceRoot: root,
    coreHome: root,
    browserDescriptorPath: path.join(root, "launcher.json"),
  });
  const child = { pid: 123_456_781, exitCode: null, signalCode: null, managed: true };
  const confirmations = [];
  supervisor.tunnel = child;
  supervisor.runTunnelStopCommand = async () => ({ code: 0, output: "{}" });
  supervisor.waitForTunnelStopped = async (_config, timeoutMs) => {
    confirmations.push(timeoutMs);
  };
  try {
    await supervisor.stopTunnelGracefully({ tunnel: {} }, 10);
    assert.deepEqual(confirmations, [10]);
    assert.equal(supervisor.tunnel, null);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("failed native tunnel shutdown keeps the managed runtime monitored", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "web2harness-tunnel-stop-refused-"));
  const supervisor = new RuntimeSupervisor({
    app: { getVersion: () => "0.2.0", isPackaged: false },
    logger: { info() {}, warn() {}, error() {} },
    sourceRoot: root,
    coreHome: root,
    browserDescriptorPath: path.join(root, "launcher.json"),
  });
  const child = { pid: 123_456_780, exitCode: null, signalCode: null };
  let monitorRestarts = 0;
  supervisor.tunnel = child;
  supervisor.runTunnelStopCommand = async () => ({ code: 9, output: "runtime refused stop" });
  supervisor.startTunnelMonitor = () => { monitorRestarts += 1; };
  try {
    await assert.rejects(
      supervisor.stopTunnelGracefully({ tunnel: {} }, 10),
      /runtime refused stop/,
    );
    assert.equal(supervisor.tunnel, child);
    assert.equal(monitorRestarts, 1);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("an accepted tunnel stop without terminal proof keeps the alias supervised", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "web2harness-tunnel-stop-unconfirmed-"));
  const supervisor = new RuntimeSupervisor({
    app: { getVersion: () => "0.2.0", isPackaged: false },
    logger: { info() {}, warn() {}, error() {} },
    sourceRoot: root,
    coreHome: root,
    browserDescriptorPath: path.join(root, "launcher.json"),
  });
  const managed = { pid: null, exitCode: null, signalCode: null, managed: true };
  let monitorRestarts = 0;
  supervisor.tunnel = managed;
  supervisor.runTunnelStopCommand = async () => ({ code: 0, output: "{}" });
  supervisor.waitForTunnelStopped = async () => {
    throw new Error("native status remained ambiguous");
  };
  supervisor.startTunnelMonitor = () => { monitorRestarts += 1; };
  try {
    await assert.rejects(
      supervisor.stopTunnelGracefully({ tunnel: {} }, 10),
      /native status remained ambiguous/,
    );
    assert.equal(supervisor.tunnel, managed);
    assert.equal(monitorRestarts, 1);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("stopping a tunnel monitor invalidates results from its previous generation", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "web2harness-tunnel-monitor-generation-"));
  const supervisor = new RuntimeSupervisor({
    app: { getVersion: () => "0.2.0", isPackaged: false },
    logger: { info() {}, warn() {}, error() {} },
    sourceRoot: root,
    coreHome: root,
    browserDescriptorPath: path.join(root, "launcher.json"),
  });
  try {
    const before = supervisor.tunnelMonitorGeneration;
    supervisor.stopTunnelMonitor();
    assert.equal(supervisor.tunnelMonitorGeneration, before + 1);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("launcher shutdown reacquires a managed tunnel that was between monitor and recovery states", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "web2harness-tunnel-stop-reconcile-"));
  const supervisor = new RuntimeSupervisor({
    app: { getVersion: () => "0.2.0", isPackaged: false },
    logger: { info() {}, warn() {}, error() {} },
    sourceRoot: root,
    coreHome: root,
    browserDescriptorPath: path.join(root, "launcher.json"),
  });
  const config = { mode: "mcp-bridge", tunnel: { alias: "web2harness" } };
  let stops = 0;
  let confirmations = 0;
  supervisor.readConfig = () => config;
  supervisor.readTunnelHealth = async () => ({
    ready: true,
    pid: 123_456_779,
    state: "ready",
    processRunning: true,
    healthy: true,
    absent: false,
    statusKnown: true,
    detail: "state=ready",
  });
  supervisor.runTunnelStopCommand = async () => {
    stops += 1;
    return { code: 0, output: "{}" };
  };
  supervisor.waitForTunnelStopped = async () => {
    confirmations += 1;
  };
  try {
    assert.deepEqual(await supervisor.stopForSetup(), { status: "stopped" });
    assert.equal(stops, 1);
    assert.equal(confirmations, 1);
    assert.equal(supervisor.tunnel, null);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("crash-loop diagnostics include the last redacted child failure", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "web2harness-crash-loop-diagnostic-"));
  const operations = [];
  const supervisor = new RuntimeSupervisor({
    app: { getVersion: () => "0.2.0", isPackaged: false },
    logger: { info() {}, warn() {}, error() {} },
    sourceRoot: root,
    coreHome: root,
    browserDescriptorPath: path.join(root, "launcher.json"),
    publishOperation: operation => operations.push(operation),
  });
  supervisor.restartHistory.tunnel = Array.from(
    { length: MAX_RESTARTS_PER_WINDOW },
    () => Date.now(),
  );
  supervisor.lastChildFailure.tunnel = "tunnel exited (1): invalid profile for [tunnel-id]";
  try {
    supervisor.scheduleRecovery("tunnel");
    const failure = operations.at(-1);
    assert.equal(failure.status, "failed");
    assert.match(failure.message, /automatic restart is disabled/);
    assert.match(failure.message, /last failure: tunnel exited \(1\): invalid profile for \[tunnel-id\]/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("launcher supervisor refuses shutdown while a Codex turn is active and compensates the drain", async () => {
  const actions = [];
  const supervisor = new RuntimeSupervisor({
    app: { getVersion: () => "0.2.0", isPackaged: false },
    logger: { info() {}, warn() {}, error() {} },
    sourceRoot: os.tmpdir(),
    coreHome: os.tmpdir(),
    browserDescriptorPath: path.join(os.tmpdir(), "launcher.json"),
  });
  supervisor.control = async (_config, action) => {
    actions.push(action);
    return action === "drain"
      ? { accepting_turns: false, active_http_turns: 1, active_browser_turns: 0 }
      : { accepting_turns: true, active_http_turns: 1, active_browser_turns: 0 };
  };
  await assert.rejects(
    supervisor.acquireDrain({}, 0),
    /atomic idleness could not be proven.*1 active HTTP turn/,
  );
  assert.deepEqual(actions, ["drain", "resume"]);
});

test("launcher supervisor waits for an in-flight HTTP turn to finish after draining", async () => {
  const actions = [];
  const supervisor = new RuntimeSupervisor({
    app: { getVersion: () => "0.2.0", isPackaged: false },
    logger: { info() {}, warn() {}, error() {} },
    sourceRoot: os.tmpdir(),
    coreHome: os.tmpdir(),
    browserDescriptorPath: path.join(os.tmpdir(), "launcher.json"),
  });
  let drainChecks = 0;
  supervisor.control = async (_config, action) => {
    actions.push(action);
    drainChecks += 1;
    return {
      accepting_turns: false,
      active_http_turns: drainChecks === 1 ? 1 : 0,
      active_browser_turns: 0,
    };
  };

  await supervisor.acquireDrain({}, 1_000);
  assert.deepEqual(actions, ["drain", "drain"]);
});

test("explicit launcher shutdown cancels active turns before the graceful stop", async () => {
  const actions = [];
  const supervisor = new RuntimeSupervisor({
    app: { getVersion: () => "0.2.0", isPackaged: false },
    logger: { info() {}, warn() {}, error() {} },
    sourceRoot: os.tmpdir(),
    coreHome: os.tmpdir(),
    browserDescriptorPath: path.join(os.tmpdir(), "launcher.json"),
  });
  supervisor.cancelActiveTurns = async () => {
    actions.push("cancel-turns");
    return { cancelledHttpTurns: 1, cancelledBrowserTurns: 1 };
  };
  supervisor.stopForSetup = async () => {
    actions.push("graceful-stop");
    return { status: "stopped" };
  };

  assert.deepEqual(
    await supervisor.shutdown({ cancelActiveTurns: true, force: true }),
    { status: "stopped" },
  );
  assert.deepEqual(actions, ["cancel-turns", "graceful-stop"]);
});

for (const reason of [undefined, "browser_surface_bootstrap_timeout", "helper_heartbeat_expired"])
test(`launcher supervisor forwards exact trace cancellation: ${reason ?? "user close"}`, async () => {
  const supervisor = new RuntimeSupervisor({
    app: { getVersion: () => "0.2.0", isPackaged: false },
    logger: { info() {}, warn() {}, error() {} },
    sourceRoot: os.tmpdir(),
    coreHome: os.tmpdir(),
    browserDescriptorPath: path.join(os.tmpdir(), "launcher.json"),
  });
  supervisor.readConfig = () => ({ controlToken: "control", host: "127.0.0.1", port: 17841 });
  supervisor.daemon = { exitCode: null, signalCode: null };
  supervisor.control = async (_config, action, options) => {
    assert.equal(action, "cancel-turn");
    assert.deepEqual(options.body, { traceId: "trace_exact", ...(reason ? { reason } : {}) });
    assert.equal(options.timeoutMs, 15_000);
    return {
      status: "ok",
      trace_id: "trace_exact",
      cancelled_browser_turns: 1,
      cancelled_broker_turns: 1,
    };
  };

  const result = await supervisor.cancelBrowserTurn("trace_exact", reason);
  assert.equal(result.trace_id, "trace_exact");
});

test("explicit launcher shutdown force-stops only its owned runtime when graceful shutdown fails", async () => {
  const actions = [];
  const supervisor = new RuntimeSupervisor({
    app: { getVersion: () => "0.2.0", isPackaged: false },
    logger: { info() {}, warn() {}, error() {} },
    sourceRoot: os.tmpdir(),
    coreHome: os.tmpdir(),
    browserDescriptorPath: path.join(os.tmpdir(), "launcher.json"),
  });
  supervisor.cancelActiveTurns = async () => { actions.push("cancel-turns"); };
  supervisor.stopForSetup = async () => {
    actions.push("graceful-stop");
    throw new Error("daemon still reports one HTTP turn");
  };
  supervisor.forceStopOwnedRuntime = async error => {
    actions.push(`forced-stop:${error.message}`);
    return { status: "forced", detail: error.message };
  };

  assert.deepEqual(
    await supervisor.shutdown({ cancelActiveTurns: true, force: true }),
    { status: "forced", detail: "daemon still reports one HTTP turn" },
  );
  assert.deepEqual(actions, [
    "cancel-turns",
    "graceful-stop",
    "forced-stop:daemon still reports one HTTP turn",
  ]);
});

test("launcher resumes an owned drained daemon before reporting it ready", async () => {
  const supervisor = new RuntimeSupervisor({
    app: { getVersion: () => "0.2.0", isPackaged: false },
    logger: { info() {}, warn() {}, error() {} },
    sourceRoot: os.tmpdir(),
    coreHome: os.tmpdir(),
    browserDescriptorPath: path.join(os.tmpdir(), "launcher.json"),
  });
  const child = { pid: 123_456_789, exitCode: null, signalCode: null };
  let accepting = false;
  const actions = [];
  supervisor.daemon = child;
  supervisor.proxyHealth = async (_config, _timeoutMs, expectedPid, requireAccepting) => (
    expectedPid === child.pid && (!requireAccepting || accepting)
  );
  supervisor.control = async (_config, action) => {
    actions.push(action);
    accepting = true;
    return { status: "ok", accepting_turns: true };
  };
  supervisor.waitForProxy = async () => {
    assert.equal(accepting, true);
  };

  await supervisor.startDaemon({});
  assert.deepEqual(actions, ["resume"]);
  assert.equal(supervisor.daemon, child);
});

test("launcher restarts the daemon when a failed stop already terminated the drained child", async () => {
  const supervisor = new RuntimeSupervisor({
    app: { getVersion: () => "0.2.0", isPackaged: false },
    logger: { info() {}, warn() {}, error() {} },
    sourceRoot: os.tmpdir(),
    coreHome: os.tmpdir(),
    browserDescriptorPath: path.join(os.tmpdir(), "launcher.json"),
  });
  let portReleased = 0;
  let starts = 0;
  supervisor.daemon = null;
  supervisor.waitForPortRelease = async () => { portReleased += 1; };
  supervisor.startDaemon = async () => {
    starts += 1;
    supervisor.daemon = { pid: 123_456_782, exitCode: null, signalCode: null };
  };

  const result = await supervisor.restoreDrainedDaemon({});
  assert.deepEqual(result, { status: "restarted", pid: 123_456_782 });
  assert.equal(portReleased, 1);
  assert.equal(starts, 1);
});

test("a daemon that exits during its health probe is restarted, and one that survives it is a fault", async () => {
  const supervisorFor = () => new RuntimeSupervisor({
    app: { getVersion: () => "0.2.0", isPackaged: false },
    logger: { info() {}, warn() {}, error() {} },
    sourceRoot: os.tmpdir(),
    coreHome: os.tmpdir(),
    browserDescriptorPath: path.join(os.tmpdir(), "launcher.json"),
  });
  const exiting = supervisorFor();
  const child = { pid: process.pid, exitCode: null, signalCode: null };
  exiting.daemon = child;
  exiting.proxyHealth = async () => { child.exitCode = 1; return false; };
  exiting.waitForPortRelease = async () => {};
  exiting.startDaemon = async () => { exiting.daemon = { pid: 123_456_783, exitCode: null, signalCode: null }; };
  assert.deepEqual(await exiting.restoreDrainedDaemon({}), { status: "restarted", pid: 123_456_783 });

  const surviving = supervisorFor();
  surviving.daemon = { pid: process.pid, exitCode: null, signalCode: null };
  surviving.proxyHealth = async () => false;
  surviving.waitForChildExit = async () => { throw new Error("still running"); };
  surviving.startDaemon = async () => { throw new Error("must not start a second daemon"); };
  await assert.rejects(surviving.restoreDrainedDaemon({}), /still alive but no longer provides matching health evidence/);
});

test("launcher marks compensation ready only after both owned runtime processes pass health checks", async () => {
  const supervisor = new RuntimeSupervisor({
    app: { getVersion: () => "0.2.0", isPackaged: false },
    logger: { info() {}, warn() {}, error() {} },
    sourceRoot: os.tmpdir(),
    coreHome: os.tmpdir(),
    browserDescriptorPath: path.join(os.tmpdir(), "launcher.json"),
  });
  supervisor.daemon = { pid: 123_456_783, exitCode: null, signalCode: null };
  supervisor.proxyHealth = async () => true;
  assert.equal(await supervisor.ownedRuntimeReady({ mode: "browser-only" }), true);

  supervisor.tunnel = { pid: 123_456_784, exitCode: null, signalCode: null };
  supervisor.tunnelHealth = async () => false;
  assert.equal(await supervisor.ownedRuntimeReady({ mode: "mcp-bridge" }), false);
  supervisor.tunnelHealth = async () => true;
  assert.equal(await supervisor.ownedRuntimeReady({ mode: "mcp-bridge" }), true);
});

test("failed initial health checks stop their child without scheduling crash recovery", async (t) => {
  const fixtureParent = path.resolve(os.tmpdir());
  const root = fs.mkdtempSync(path.join(fixtureParent, "web2harness-startup-cleanup-"));
  const childPath = path.join(root, "child.cjs");
  // Bound the fixture even if the OS refuses process-tree termination. This exit is not a pass.
  const watchdogExitCode = 99;
  fs.writeFileSync(childPath, `
setTimeout(() => process.exit(${watchdogExitCode}), 5_000);
process.stdout.write("ready\\n");
`);
  const supervisor = new RuntimeSupervisor({
    app: { getVersion: () => "0.2.0", isPackaged: false },
    logger: { info() {}, warn() {}, error() {} },
    sourceRoot: root,
    coreHome: root,
    browserDescriptorPath: path.join(root, "launcher.json"),
    runtimeInvocationFactory: () => ({
      executable: process.execPath,
      args: [childPath],
      cwd: root,
    }),
  });
  let recoveries = 0;
  let childClosed;
  supervisor.waitForProxy = async () => {
    const child = supervisor.daemon;
    childClosed = new Promise((resolve) => child.once("close", (code) => resolve(code)));
    await new Promise((resolve, reject) => {
      let output = "";
      const finish = (error) => {
        child.off("error", onError);
        child.off("close", onClose);
        child.stdout.off("data", onData);
        if (error) reject(error);
        else resolve();
      };
      const onError = (error) => finish(error);
      const onClose = () => finish(new Error("fixture child exited before readiness"));
      const onData = (data) => {
        output += data.toString();
        if (output.includes("\n")) finish(output === "ready\n"
          ? undefined : new Error(`unexpected fixture child output: ${output}`));
      };
      child.once("error", onError);
      child.once("close", onClose);
      child.stdout.on("data", onData);
    });
    throw new Error("synthetic health failure");
  };
  supervisor.scheduleRecovery = () => {
    recoveries += 1;
  };
  try {
    await assert.rejects(supervisor.startDaemon({}), { message: "synthetic health failure" });
    assert.notEqual(await childClosed, watchdogExitCode, "the supervisor must stop its child before the watchdog");
    assert.equal(supervisor.daemon, null);
    assert.equal(recoveries, 0);
  } finally {
    await supervisor.stopChild("daemon").catch((error) => t.diagnostic(error.message));
    // Windows keeps a live child's cwd locked. Do not mask the assertion with rm's EPERM.
    await childClosed;
    assert.equal(path.dirname(path.resolve(root)), fixtureParent);
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("launcher preserves stale ownership evidence when an old active runtime cannot be drained", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "web2harness-active-stale-"));
  const descriptorPath = path.join(root, "runtime", "launcher-browser.json");
  const statePath = path.join(root, "runtime", "launcher-supervisor.json");
  fs.mkdirSync(path.dirname(descriptorPath), { recursive: true });
  fs.writeFileSync(descriptorPath, "{}\n");
  fs.writeFileSync(path.join(root, "config.json"), `${JSON.stringify(launcherConfig(descriptorPath, {
    releaseVersion: "0.1.16",
    controlToken: "active-stale-control-token-0123456789abcdef",
  }))}\n`);
  const staleState = {
    version: 1,
    ownerPid: 999_999_999,
    daemonPid: process.pid,
    tunnelPid: null,
    status: "ready",
    updatedAt: new Date().toISOString(),
  };
  fs.writeFileSync(statePath, `${JSON.stringify(staleState)}\n`);
  const supervisor = new RuntimeSupervisor({
    app: { getVersion: () => "0.2.0", isPackaged: false },
    logger: { info() {}, warn() {}, error() {} },
    sourceRoot: root,
    coreHome: root,
    browserDescriptorPath: descriptorPath,
  });
  supervisor.proxyHealth = async () => true;
  supervisor.stopStaleOwnedRuntime = async () => {
    throw new Error("daemon has 0 active HTTP turn(s) and 1 active browser turn(s)");
  };

  try {
    const result = await supervisor.startConfigured();
    assert.equal(result.status, "external");
    assert.match(result.detail, /1 active browser turn/);
    assert.deepEqual(JSON.parse(fs.readFileSync(statePath, "utf8")), staleState);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("launcher recovers a stale tunnel even when no stale Responses proxy is reachable", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "web2harness-stale-tunnel-only-"));
  const descriptorPath = path.join(root, "runtime", "launcher-browser.json");
  fs.mkdirSync(path.dirname(descriptorPath), { recursive: true });
  fs.writeFileSync(descriptorPath, "{}\n");
  fs.writeFileSync(path.join(root, "config.json"), `${JSON.stringify(launcherConfig(descriptorPath, {
    mode: "mcp-bridge",
    controlToken: "stale-tunnel-control-token-0123456789abcdef",
    tunnel: {
      binaryPath: path.join(root, "tunnel-client"),
      tunnelId: "tunnel_0123456789abcdef0123456789abcdef",
      runtimeKeyFile: path.join(root, "runtime.key"),
      profileDir: path.join(root, "profiles"),
      profileName: "web2harness",
      alias: "web2harness",
    },
  }))}\n`);
  fs.writeFileSync(path.join(root, "runtime", "launcher-supervisor.json"), `${JSON.stringify({
    version: 1,
    ownerPid: 999_999_999,
    daemonPid: null,
    tunnelPid: process.pid,
    status: "degraded",
    updatedAt: new Date().toISOString(),
  })}\n`);
  const supervisor = new RuntimeSupervisor({
    app: { getVersion: () => "0.2.0", isPackaged: false },
    logger: { info() {}, warn() {}, error() {} },
    sourceRoot: root,
    coreHome: root,
    browserDescriptorPath: descriptorPath,
  });
  let recovered = 0;
  supervisor.proxyHealth = async () => false;
  supervisor.stopStaleOwnedRuntime = async () => {
    recovered += 1;
    return true;
  };
  supervisor.startTunnel = async () => {
    supervisor.tunnel = { pid: 123_456_780 };
  };
  supervisor.startDaemon = async () => {
    supervisor.daemon = { pid: 123_456_781 };
  };
  try {
    const result = await supervisor.startConfigured();
    assert.equal(result.status, "ready");
    assert.equal(recovered, 1);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("stale ownership recovery stops a managed tmux runtime even though it has no PID", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "web2harness-stale-tmux-tunnel-"));
  const supervisor = new RuntimeSupervisor({
    app: { getVersion: () => "0.2.0", isPackaged: false },
    logger: { info() {}, warn() {}, error() {} },
    sourceRoot: root,
    coreHome: root,
    browserDescriptorPath: path.join(root, "launcher.json"),
  });
  fs.mkdirSync(path.dirname(supervisor.statePath), { recursive: true });
  fs.writeFileSync(supervisor.statePath, `${JSON.stringify({
    version: 1,
    ownerPid: 999_999_999,
    daemonPid: null,
    tunnelPid: null,
    status: "ready",
    updatedAt: new Date().toISOString(),
  })}\n`);
  supervisor.proxyHealthPayload = async () => null;
  supervisor.waitForKnownTunnelStatus = async () => ({
    ready: true,
    pid: null,
    state: "ready",
    processRunning: true,
    healthy: true,
    absent: false,
    statusKnown: true,
    detail: "state=ready; process_running=true; healthy=true; ready=true; pid=missing",
  });
  let stops = 0;
  supervisor.runTunnelStopCommand = async () => {
    stops += 1;
    return { code: 0, output: "{}" };
  };
  supervisor.waitForTunnelStopped = async () => ({
    ready: false,
    pid: null,
    state: "stopped",
    processRunning: false,
    absent: false,
    statusKnown: true,
    detail: "state=stopped; process_running=false",
  });
  try {
    assert.equal(await supervisor.stopStaleOwnedRuntime({
      mode: "mcp-bridge",
      tunnel: { alias: "web2harness" },
    }), true);
    assert.equal(stops, 1);
    assert.equal(fs.existsSync(supervisor.statePath), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("launcher fails closed on a corrupt runtime ownership marker", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "web2harness-corrupt-runtime-state-"));
  const supervisor = new RuntimeSupervisor({
    app: { getVersion: () => "0.2.0", isPackaged: false },
    logger: { info() {}, warn() {}, error() {} },
    sourceRoot: root,
    coreHome: root,
    browserDescriptorPath: path.join(root, "launcher.json"),
  });
  fs.mkdirSync(path.dirname(supervisor.statePath), { recursive: true });
  fs.writeFileSync(supervisor.statePath, "{\"version\":1}\n");
  try {
    assert.throws(() => supervisor.readState(), /ownership state is invalid/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("launcher clears an empty stale ownership marker when Windows reuses its PID", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "web2harness-reused-owner-pid-"));
  const pidOccupant = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
    stdio: "ignore",
  });
  const supervisor = new RuntimeSupervisor({
    app: { getVersion: () => "0.2.0", isPackaged: false },
    logger: { info() {}, warn() {}, error() {} },
    sourceRoot: root,
    coreHome: root,
    browserDescriptorPath: path.join(root, "launcher.json"),
  });
  fs.mkdirSync(path.dirname(supervisor.statePath), { recursive: true });
  fs.writeFileSync(supervisor.statePath, `${JSON.stringify({
    version: 1,
    ownerPid: pidOccupant.pid,
    daemonPid: null,
    tunnelPid: null,
    status: "failed",
    updatedAt: new Date().toISOString(),
  })}\n`);
  try {
    assert.deepEqual(await supervisor.startConfigured(), { status: "not-configured" });
    assert.equal(fs.existsSync(supervisor.statePath), false);
  } finally {
    pidOccupant.kill("SIGTERM");
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a failed MCP Bridge runtime marker with no child evidence cannot block removal on a stalled tunnel probe", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "web2harness-dead-runtime-removal-"));
  const descriptorPath = path.join(root, "runtime", "launcher-browser.json");
  const configPath = path.join(root, "config.json");
  const statePath = path.join(root, "runtime", "launcher-supervisor.json");
  fs.mkdirSync(path.dirname(descriptorPath), { recursive: true });
  fs.writeFileSync(descriptorPath, "{}\n");
  fs.writeFileSync(configPath, `${JSON.stringify(launcherConfig(descriptorPath, {
    mode: "mcp-bridge",
    tunnel: {
      binaryPath: path.join(root, "tunnel-client"),
      tunnelId: "tunnel_0123456789abcdef0123456789abcdef",
      runtimeKeyFile: path.join(root, "runtime.key"),
      profileDir: path.join(root, "profiles"),
      profileName: "web2harness",
      alias: "web2harness",
    },
  }))}\n`);
  fs.writeFileSync(statePath, `${JSON.stringify({
    version: 1,
    ownerPid: process.pid,
    daemonPid: null,
    tunnelPid: null,
    status: "external",
    updatedAt: new Date().toISOString(),
  })}\n`);
  const supervisor = new RuntimeSupervisor({
    app: { getVersion: () => "0.2.0", isPackaged: false },
    logger: { info() {}, warn() {}, error() {} },
    sourceRoot: root,
    coreHome: root,
    browserDescriptorPath: descriptorPath,
  });
  let tunnelProbes = 0;
  supervisor.proxyHealth = async () => false;
  supervisor.readTunnelHealth = async () => {
    tunnelProbes += 1;
    throw new Error("Tunnel health probe timed out after 5000ms");
  };
  try {
    assert.deepEqual(await supervisor.stopForSetup(), { status: "stopped" });
    assert.equal(tunnelProbes, 0);
    assert.equal(fs.existsSync(statePath), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("external migration clears only stale launcher ownership evidence", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "web2harness-external-migration-"));
  const supervisor = new RuntimeSupervisor({
    app: { getVersion: () => "0.2.0", isPackaged: false },
    logger: { info() {}, warn() {}, error() {} },
    sourceRoot: root,
    coreHome: root,
    browserDescriptorPath: path.join(root, "launcher.json"),
  });
  fs.mkdirSync(path.dirname(supervisor.statePath), { recursive: true });
  const state = (ownerPid) => ({
    version: 1,
    ownerPid,
    daemonPid: null,
    tunnelPid: null,
    status: "failed",
    updatedAt: new Date().toISOString(),
  });
  try {
    fs.writeFileSync(supervisor.statePath, `${JSON.stringify(state(process.pid))}\n`);
    assert.throws(
      () => supervisor.prepareExternalMigration(),
      /ownership processes are still alive/,
    );
    fs.writeFileSync(supervisor.statePath, `${JSON.stringify(state(999_999_999))}\n`);
    supervisor.prepareExternalMigration();
    assert.equal(fs.existsSync(supervisor.statePath), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

for (const launcherProfile of ["production", "development"]) {
test(launcherProfile + " supervisor starts, health-checks, drains, and stops its daemon", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "web2harness-supervisor-"));
  const descriptorPath = path.join(root, "runtime", "launcher-browser.json");
  const configPath = path.join(root, "config.json");
  const serverPath = path.join(root, "fake-runtime.cjs");
  const port = await freePort();
  fs.mkdirSync(path.dirname(descriptorPath), { recursive: true });
  fs.writeFileSync(descriptorPath, "{}\n");
  fs.writeFileSync(configPath, `${JSON.stringify(launcherConfig(descriptorPath, {
    port,
    ...(launcherProfile === "development" ? { purpose: "dev-harness" } : {}),
    controlToken: "runtime-supervisor-control-token-0123456789abcdef",
  }))}\n`);
  fs.writeFileSync(serverPath, `
const fs = require("node:fs");
const http = require("node:http");
const config = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
let draining = false;
const server = http.createServer((request, response) => {
  response.setHeader("content-type", "application/json");
  if (request.url === "/healthz") {
    response.end(JSON.stringify({
      status: "ok",
      service: "web2harness",
      mode: config.mode,
      version: config.releaseVersion,
      pid: process.pid,
      accepting_turns: !draining,
    }));
    return;
  }
  if (request.method === "POST" && request.url === "/admin/drain") draining = true;
  else if (request.method === "POST" && request.url === "/admin/resume") draining = false;
  else if (request.method === "POST" && request.url === "/admin/shutdown" && draining) {
    response.end(JSON.stringify({ status: "ok", accepting_turns: false, active_http_turns: 0, active_browser_turns: 0 }));
    server.close(() => process.exit(0));
    return;
  }
  else {
    response.statusCode = 404;
    response.end("{}");
    return;
  }
  response.end(JSON.stringify({ accepting_turns: !draining, active_http_turns: 0, active_browser_turns: 0 }));
});
server.listen(config.port, config.host);
process.once("SIGTERM", () => server.close(() => process.exit(0)));
`);

  const records = [];
  const logger = {
    info(event, detail) { records.push({ level: "info", event, detail }); },
    warn(event, detail) { records.push({ level: "warning", event, detail }); },
    error(event, detail) { records.push({ level: "error", event, detail }); },
  };
  const supervisor = new RuntimeSupervisor({
    app: { getVersion: () => "0.2.0", isPackaged: false },
    logger,
    launcherProfile,
    sourceRoot: root,
    coreHome: root,
    browserDescriptorPath: descriptorPath,
    runtimeInvocationFactory: () => ({
      executable: process.execPath,
      args: [serverPath, configPath],
      cwd: root,
    }),
  });

  try {
    const started = await supervisor.startIfConfigured();
    assert.equal(started.status, "ready");
    const state = JSON.parse(fs.readFileSync(path.join(root, "runtime", "launcher-supervisor.json"), "utf8"));
    assert.equal(state.status, "ready");
    assert.equal(Number.isInteger(state.daemonPid), true);
    assert.equal((await fetch(`http://127.0.0.1:${port}/healthz`)).ok, true);

    const stopped = await supervisor.stopForSetup();
    assert.equal(stopped.status, "stopped");
    assert.equal(fs.existsSync(path.join(root, "runtime", "launcher-supervisor.json")), false);
    assert.equal(records.some((record) => record.event === "runtime.daemon_started"), true);
  } finally {
    await supervisor.stopForSetup().catch(() => {});
    fs.rmSync(root, { recursive: true, force: true });
  }
});

}

test("launcher supervisor safely replaces an idle daemon left by a crashed launcher owner", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "web2harness-stale-owner-"));
  const descriptorPath = path.join(root, "runtime", "launcher-browser.json");
  const statePath = path.join(root, "runtime", "launcher-supervisor.json");
  const configPath = path.join(root, "config.json");
  const serverPath = path.join(root, "fake-runtime.cjs");
  const port = await freePort();
  fs.mkdirSync(path.dirname(descriptorPath), { recursive: true });
  fs.writeFileSync(descriptorPath, "{}\n");
  fs.writeFileSync(configPath, `${JSON.stringify(launcherConfig(descriptorPath, {
    port,
    controlToken: "stale-owner-test-control-token-0123456789",
  }))}\n`);
  fs.writeFileSync(serverPath, `
const fs = require("node:fs");
const http = require("node:http");
const config = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
let draining = false;
const server = http.createServer((request, response) => {
  response.setHeader("content-type", "application/json");
  response.setHeader("connection", "close");
  if (request.url === "/healthz") {
    response.end(JSON.stringify({
      status: "ok",
      service: "web2harness",
      mode: config.mode,
      version: config.releaseVersion,
      pid: process.pid,
      accepting_turns: !draining,
    }));
    return;
  }
  if (request.headers.authorization !== "Bearer " + config.controlToken) {
    response.statusCode = 401;
    response.end("{}");
    return;
  }
  if (request.method === "POST" && request.url === "/admin/drain") draining = true;
  else if (request.method === "POST" && request.url === "/admin/resume") draining = false;
  else if (request.method === "POST" && request.url === "/admin/shutdown" && draining) {
    response.end(JSON.stringify({ status: "ok", accepting_turns: false, active_http_turns: 0, active_browser_turns: 0 }));
    server.close(() => process.exit(0));
    return;
  } else {
    response.statusCode = 404;
    response.end("{}");
    return;
  }
  response.end(JSON.stringify({ status: "ok", accepting_turns: !draining, active_http_turns: 0, active_browser_turns: 0 }));
});
server.listen(config.port, config.host);
`);
  const stale = spawn(process.execPath, [serverPath, configPath], {
    cwd: root,
    stdio: "ignore",
  });
  const logger = { info() {}, warn() {}, error() {} };
  const supervisor = new RuntimeSupervisor({
    app: { getVersion: () => "0.2.0", isPackaged: false },
    logger,
    sourceRoot: root,
    coreHome: root,
    browserDescriptorPath: descriptorPath,
    runtimeInvocationFactory: () => ({
      executable: process.execPath,
      args: [serverPath, configPath],
      cwd: root,
    }),
  });

  try {
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline) {
      try {
        if ((await fetch(`http://127.0.0.1:${port}/healthz`)).ok) break;
      } catch {}
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.equal((await fetch(`http://127.0.0.1:${port}/healthz`)).ok, true);
    fs.writeFileSync(statePath, `${JSON.stringify({
      version: 1,
      ownerPid: 999_999_999,
      daemonPid: stale.pid,
      tunnelPid: null,
      status: "ready",
      updatedAt: new Date().toISOString(),
    })}\n`);

    const started = await supervisor.startIfConfigured();
    assert.equal(started.status, "ready");
    assert.notEqual(started.daemonPid, stale.pid);
    // The old process can release its port before Node delivers its exit event.
    if (stale.exitCode === null && !stale.killed) await new Promise((resolve, reject) => {
      const timer = setTimeout(() => { stale.removeListener("exit", exited); reject(new Error("Owned stale fixture did not exit")); }, 5_000);
      const exited = () => { clearTimeout(timer); resolve(); };
      stale.once("exit", exited);
    });
    assert.equal(stale.exitCode !== null || stale.killed, true);
  } finally {
    await supervisor.stopForSetup().catch(() => {});
    if (stale.exitCode === null) stale.kill("SIGTERM");
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("observed CLI fresh-conversation changes retire completed tabs once and defer launcher transactions", async () => {
  const vm = require("node:vm");
  const { BrowserHost } = require("../../electron/browser/browser-host.cjs");
  const { releaseRetainedConversation } = require("../../electron/runtime/retained-turn-release.cjs");
  const main = fs.readFileSync(path.join(__dirname, "../../electron/main.cjs"), "utf8");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "web2harness-fresh-config-"));
  const descriptorPath = path.join(root, "launcher.json");
  const configPath = path.join(root, "config.json");
  const state = { experimentalFreshConversationPerTurn: false, useSavedChats: false };
  const key = "a".repeat(64);
  const old = { id: "old", traceId: "old-trace", status: "ready", interactionMode: "automatic", conversationKey: key,
    connectorIdentity: "Codex Native2", connectorBound: true };
  const active = { id: "active", traceId: "active-trace", status: "running", interactionMode: "automatic", conversationKey: key };
  const manual = { id: "manual", status: "ready", interactionMode: "manual", conversationKey: "b".repeat(64) };
  let operation = null, updates = 0;
  const removed = [];
  const browserHost = Object.assign(Object.create(BrowserHost.prototype), {
    manualOperation: null, turnTabs: new Map([[old.id, old], [active.id, active], [manual.id, manual]]),
    userCancelledTurnOwners: new Map(), logger: { info() {} },
    removeTurnTab(tab, abort) { assert.equal(abort, false); removed.push(tab.id); this.turnTabs.delete(tab.id); },
    createTurnTab: async () => ({ id: "new", surfaceId: "new-surface" }),
    syncViewVisibility() {}, snapshot: () => ({}), publishState() {}, writeDescriptor() {},
  });
  const sandbox = {
    browserHost, releaseRetainedConversation, runtimeHost: { currentOperation: () => operation },
    stateStore: { read: () => ({ ...state }), update: patch => { updates++; return Object.assign(state, patch); } },
    send() {},
  };
  vm.runInNewContext(main.slice(main.indexOf("function syncFreshConversationPreference("), main.indexOf("function registerIpc(")), sandbox);
  const supervisor = new RuntimeSupervisor({ coreHome: root, browserDescriptorPath: descriptorPath,
    onConfigRead: config => sandbox.syncFreshConversationPreference(sandbox.stateStore, config) });
  const persist = enabled => fs.writeFileSync(configPath, JSON.stringify(launcherConfig(descriptorPath, {
    solAvailable: true, browserInteractionMode: "automatic", experimentalFreshConversationPerTurn: enabled, useSavedChats: false,
  })));
  try {
    persist(true);
    operation = "fresh-conversation-per-turn";
    supervisor.readConfig();
    assert.deepEqual(removed, [], "an uncommitted setup config must not retire history");
    persist(false);
    operation = null;
    supervisor.readConfig();
    assert.equal(updates, 0, "rolled-back setup preserves the saved preference");
    for (const enabled of [true, false]) {
      persist(enabled); // A separate CLI updates the persisted config.
      supervisor.readConfig();
      assert.equal(state.experimentalFreshConversationPerTurn, enabled);
      supervisor.readConfig();
      assert.equal(updates, enabled ? 1 : 2, "unchanged observations do not commit or clear twice");
    }
    assert.deepEqual(removed, [old.id]);
    assert.equal(browserHost.turnTabs.get(active.id), active);
    assert.equal(browserHost.turnTabs.get(manual.id), manual);
    const lease = await browserHost.beginTurn("new-trace", false, 123, key, "Codex Native2");
    assert.equal(lease.reused, false);
    assert.equal(lease.tabId, "new");
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("legacy DEV migration never probes or controls the production-default Responses port", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cgw-dev-legacy-"));
  const descriptorPath = path.join(root, "runtime", "launcher-browser.json");
  fs.mkdirSync(path.dirname(descriptorPath), { recursive: true });
  const config = launcherConfig(descriptorPath, { purpose: "dev-harness", port: 17841 });
  fs.writeFileSync(path.join(root, "config.json"), JSON.stringify(config));
  const supervisor = new RuntimeSupervisor({
    app: { getVersion: () => config.releaseVersion, isPackaged: false },
    logger: { info() {}, warn() {}, error() {} }, sourceRoot: root, coreHome: root,
    browserDescriptorPath: descriptorPath, launcherProfile: "development",
  });
  supervisor.proxyHealth = async () => { throw new Error("must not probe production"); };
  supervisor.control = async () => { throw new Error("must not control production"); };
  supervisor.startDaemon = async () => { throw new Error("must not start on the legacy port"); };
  try {
    assert.equal((await supervisor.startIfConfigured()).status, "needs-setup");
    await supervisor.stopForSetup();
    assert.equal(supervisor.daemon, null);
    assert.equal(fs.existsSync(supervisor.statePath), false);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
