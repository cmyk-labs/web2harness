const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { CURRENT_CONNECTOR_NAME, DEV_CONNECTOR_NAME } = require("../../electron/connector-identity.cjs");
const { RuntimeHost } = require("../../electron/runtime/runtime.cjs");

test("setup child uses its dedicated stage pipe instead of the obsolete enclosing deadline", async t => {
  const parent = fs.realpathSync(os.tmpdir());
  const root = fs.mkdtempSync(path.join(parent, "web2harness-runtime-stage-pipe-"));
  t.after(() => {
    assert.equal(path.dirname(root), parent);
    assert.match(path.basename(root), /^web2harness-runtime-stage-pipe-/);
    fs.rmSync(root, { recursive: true, force: true });
  });
  const host = new RuntimeHost({ app: { getPath: () => root },
    logger: { info() {}, warn() {}, error() {} }, sourceRoot: root, browserDescriptorPath: path.join(root, "unused.json"), supervisor: {} });
  const script = path.join(root, "fixture.cjs");
  fs.writeFileSync(script, `
    const fs = require("node:fs");
    if (process.env.WEB2HARNESS_STAGE_PIPE !== "1") process.exit(2);
    const send = message => fs.writeSync(3, JSON.stringify(message) + "\\n");
    send({type:"stage", event:"begin", id:1, stage:"download"});
    setTimeout(() => {
      send({type:"stage", event:"end", id:1});
      process.stdout.write("fixture complete");
    }, 25);
  `);
  host.command = () => ({ executable: process.execPath, args: [script], cwd: root });
  const result = await host.run("fixture-setup", ["setup"], { timeoutMs: 1 });
  assert.equal(result.stdout, "fixture complete");
  assert.equal(host.activeChild, null);
});

function hostFor(existingConfig, interactionMode = "automatic") {
  const host = new RuntimeHost({
    app: {
      getPath: () => path.join(os.tmpdir(), "web2harness-runtime-host-test"),
      getVersion: () => "1.1.3",
    },
    logger: { info() {}, warn() {}, error() {} },
    sourceRoot: "/source",
    browserDescriptorPath: "/runtime/launcher-browser.json",
    supervisor: {
      readConfig: () => existingConfig,
      readSetupConfig: () => existingConfig,
      stopForSetup: async () => ({ status: "stopped" }),
      startIfConfigured: async () => ({ status: "ready" }),
    },
    getBrowserInteractionMode: () => interactionMode,
  });
  let invocation;
  host.runSetup = async (name, args, options = {}) => {
    invocation = { name, args };
    await options.afterRuntimeReady?.();
    return { code: 0, stdout: "", stderr: "" };
  };
  return { host, invocation: () => invocation };
}

function devHostFor(existingConfig, interactionMode = "automatic") {
  const host = new RuntimeHost({
    app: {
      getPath: () => path.join(os.tmpdir(), "web2harness-dev-runtime-host-test"),
      getVersion: () => "1.1.3",
    },
    logger: { info() {}, warn() {}, error() {} },
    sourceRoot: "/source",
    browserDescriptorPath: "/dev/runtime/launcher-browser.json",
    coreHome: "/dev",
    launcherProfile: "development",
    supervisor: {
      readConfig: () => existingConfig,
      readSetupConfig: () => existingConfig,
      stopForSetup: async () => ({ status: "stopped" }),
      startIfConfigured: async () => ({ status: "ready" }),
    },
    getBrowserInteractionMode: () => interactionMode,
  });
  let invocation;
  host.runDevSetup = async (name, args, options = {}) => {
    invocation = { name, args };
    await options.afterRuntimeReady?.();
    return { code: 0, stdout: "", stderr: "" };
  };
  return { host, invocation: () => invocation };
}

test("core setup preserves an existing MCP Bridge installation", async () => {
  const fixture = hostFor({ mode: "mcp-bridge", appName: "Codex Native2" });
  const result = await fixture.host.setupCore();
  assert.equal(result.mode, "mcp-bridge");
  assert.deepEqual(fixture.invocation().args, [
    "setup",
    "--mcp-bridge",
    "--browser-host-descriptor",
    "/runtime/launcher-browser.json",
    "--automatic-browser-interaction",
    "--refresh-account-capabilities",
    "--replace-codex-route",
    "--acknowledge-unofficial",
    "--restart-service",
  ]);
});

test("core setup replaces the known legacy connector identity with the direct-turn identity", async () => {
  const fixture = hostFor({ mode: "mcp-bridge", appName: "Codex Native" });
  await fixture.host.setupCore();
  assert.equal(fixture.invocation().args.includes("--app-name"), false);
  assert.equal(fixture.host.setupConnectorName(), CURRENT_CONNECTOR_NAME);
});

test("core setup starts in native-tools mode when no installation exists", async () => {
  const fixture = hostFor(null);
  const result = await fixture.host.setupCore();
  assert.equal(result.mode, "native-tools");
  assert.deepEqual(fixture.invocation().args.slice(0, 2), ["setup", "--native-tools"]);
  assert.equal(fixture.invocation().args.includes("--refresh-account-capabilities"), true);
  assert.equal(fixture.invocation().args.includes("--replace-codex-route"), true);
  assert.equal(fixture.invocation().args.includes("--chrome"), false);
});

test("core setup keeps an explicit v4 browser-only installation on re-setup", async () => {
  const fixture = hostFor({ mode: "browser-only", version: 4, browserHost: "launcher" });
  const result = await fixture.host.setupCore();
  assert.equal(result.mode, "browser-only");
  assert.deepEqual(fixture.invocation().args.slice(0, 2), ["setup", "--browser-only"]);
});

test("core setup upgrades a v3 browser-only installation to native-tools", async () => {
  const fixture = hostFor({ mode: "browser-only", version: 3, browserHost: "launcher" });
  const result = await fixture.host.setupCore();
  assert.equal(result.mode, "native-tools");
  assert.deepEqual(fixture.invocation().args.slice(0, 2), ["setup", "--native-tools"]);
});

test("core setup refuses an implicit Automatic fallback for a new Zero Risk installation", async () => {
  const fixture = hostFor(null, "manual");
  await assert.rejects(
    fixture.host.setupCore(),
    /Zero Risk must be installed through MCP setup because tunnel credentials are required/,
  );
  assert.equal(fixture.invocation(), undefined);
});

test("Zero Risk can be enabled only from an installed MCP Bridge", async () => {
  await assert.rejects(
    hostFor(null).host.setBrowserInteractionMode("manual"),
    /Install the Codex integration/,
  );
  await assert.rejects(
    hostFor({ mode: "browser-only", browserHost: "launcher" }).host.setBrowserInteractionMode("manual"),
    /Connect the MCP Bridge/,
  );
});

test("browser interaction mode changes reuse the transactional setup and refresh only automatic capabilities", async () => {
  const config = {
    mode: "mcp-bridge",
    browserHost: "launcher",
    appName: "Codex Native2",
    experimentalContextFiles: true,
  };
  const manual = hostFor(config);
  const manualResult = await manual.host.setBrowserInteractionMode("manual");
  assert.equal(manualResult.mode, "manual");
  assert.equal(manual.invocation().args.includes("--zero-risk-browser-interaction"), true);
  assert.equal(manual.invocation().args.includes("--refresh-account-capabilities"), false);
  assert.equal(manual.invocation().args.includes("--no-context-files"), false);

  const automatic = hostFor(config);
  const automaticResult = await automatic.host.setBrowserInteractionMode("automatic");
  assert.equal(automaticResult.mode, "automatic");
  assert.equal(automatic.invocation().args.includes("--automatic-browser-interaction"), true);
  assert.equal(automatic.invocation().args.includes("--refresh-account-capabilities"), true);
  assert.equal(automatic.invocation().args.includes("--context-files"), false);
});

test("switching back from Zero Risk preserves the saved automatic connector identity", async () => {
  const fixture = hostFor({
    mode: "mcp-bridge",
    browserHost: "launcher",
    appName: "Codex Zero Risk",
    automaticAppName: "Codex Native2",
    browserInteractionMode: "manual",
  }, "manual");
  await fixture.host.setBrowserInteractionMode("automatic");
  const args = fixture.invocation().args;
  assert.equal(args.includes("--app-name"), false);
  assert.equal(fixture.host.setupConnectorName(), CURRENT_CONNECTOR_NAME);
  assert.equal(args.includes("Codex Zero Risk"), false);
});

test("DEV core setup configures only the isolated harness contract", async () => {
  const fixture = devHostFor(null);
  const result = await fixture.host.setupDevCore();
  assert.equal(result.mode, "native-tools");
  assert.deepEqual(fixture.invocation(), {
    name: "dev-profile-setup",
    args: [
      "dev",
      "setup",
      "--native-tools",
      "--browser-host-descriptor",
      "/dev/runtime/launcher-browser.json",
      "--automatic-browser-interaction",
      "--refresh-account-capabilities",
      "--acknowledge-unofficial",
    ],
  });
  assert.equal(fixture.invocation().args.includes("--replace-codex-route"), false);
  assert.equal(fixture.invocation().args.includes("--restart-service"), false);
});

test("fixed budget choices use the setup transaction and preserve mode", async () => {
  for (const factory of [hostFor, devHostFor]) {
    const config = { mode: "native-tools", experimentalContextFiles: true };
    const fixture = factory(config);
    await fixture.host.setContextBudget(true);
    const { args, name } = fixture.invocation();
    assert.equal(name, "context-budgets");
    assert.ok(args.includes("--native-tools"));
    assert.equal(args.includes("--fast-context-window"), false);
    assert.equal(args.includes("--standard-context-window"), false);
    assert.ok(args.includes("--context-triple-budget"));
    assert.equal(args.includes("--context-files"), false);
    assert.equal(args.includes("--replace-codex-route"), factory === hostFor);
    assert.equal(config.contextWindows, undefined, "transaction owns persistence, not a direct pre-setup write");
  }
  const fixture = devHostFor({ mode: "native-tools", experimentalContextFiles: true });
  fixture.host.runDevSetup = async () => { throw new Error("budget setup failed"); };
  await assert.rejects(fixture.host.setContextBudget(false), /budget setup failed/);
  await assert.rejects(fixture.host.setContextBudget(0), /Invalid context budget/);
  await assert.rejects(devHostFor({ mode: "native-tools", experimentalContextFiles: false }).host.setContextBudget(true), /context file fallback/);
});

test("Context as File uses the setup transaction and refreshes the production Codex catalog", async () => {
  const fixture = hostFor({ mode: "mcp-bridge", appName: "Codex Native2" });
  const result = await fixture.host.setContextFiles(true);
  assert.equal(result.enabled, true);
  assert.deepEqual(fixture.invocation(), {
    name: "context-files",
    args: [
      "setup",
      "--mcp-bridge",
      "--browser-host-descriptor",
      "/runtime/launcher-browser.json",
      "--automatic-browser-interaction",
      "--replace-codex-route",
      "--acknowledge-unofficial",
      "--restart-service",
      "--context-files",
    ],
  });
});

test("context and conversation settings apply in one setup transaction", async () => {
  const fixture = hostFor({ mode: "native-tools", experimentalContextFiles: true });
  await fixture.host.setRuntimePreferences({ experimentalContextFiles: false, contextBudget: "standard",
    experimentalFreshConversationPerTurn: true, useSavedChats: true });
  assert.deepEqual(fixture.invocation(), {
    name: "runtime-preferences",
    args: [
      "setup",
      "--native-tools",
      "--browser-host-descriptor",
      "/runtime/launcher-browser.json",
      "--automatic-browser-interaction",
      "--acknowledge-unofficial",
      "--replace-codex-route",
      "--restart-service",
      "--no-context-files",
      "--standard-context-budget",
      "--fresh-conversation",
      "--saved-chats",
    ],
  });
  const dev = devHostFor({ mode: "native-tools", experimentalContextFiles: true });
  await dev.host.setRuntimePreferences({ useSavedChats: false });
  assert.deepEqual(dev.invocation().args.slice(-1), ["--temporary-chats"]);
  assert.equal(dev.invocation().args.includes("--replace-codex-route"), false);
  await assert.rejects(dev.host.setRuntimePreferences({}), /No context or conversation settings/);
  await assert.rejects(dev.host.setRuntimePreferences({ experimentalSkillAttachments: true }), /Invalid context or conversation setting/);
  await assert.rejects(devHostFor({ mode: "native-tools" }).host.setRuntimePreferences({ contextBudget: "triple" }), /context file fallback/);
  const manual = devHostFor({ mode: "mcp-bridge", browserInteractionMode: "manual" }, "manual");
  await assert.rejects(manual.host.setRuntimePreferences({ experimentalFreshConversationPerTurn: true }), /Zero Risk/);
  await manual.host.setRuntimePreferences({ useSavedChats: true });
  assert.ok(manual.invocation().args.includes("--saved-chats"));
});

test("Context as File updates only the isolated DEV setup transaction", async () => {
  const fixture = devHostFor({ mode: "browser-only" });
  const result = await fixture.host.setContextFiles(false);
  assert.equal(result.enabled, false);
  assert.deepEqual(fixture.invocation(), {
    name: "context-files",
    args: [
      "dev",
      "setup",
      "--browser-only",
      "--browser-host-descriptor",
      "/dev/runtime/launcher-browser.json",
      "--automatic-browser-interaction",
      "--acknowledge-unofficial",
      "--no-context-files",
    ],
  });
});

test("Zero Risk Pro transaction installs or removes only its explicit model profile", async () => {
  const config = {
    mode: "mcp-bridge",
    browserHost: "launcher",
    browserInteractionMode: "manual",
    appName: "Codex Zero Risk",
    automaticAppName: "Codex Native2",
  };
  const enabled = hostFor(config, "manual");
  const result = await enabled.host.setZeroRiskPro(true);
  assert.equal(result.enabled, true);
  assert.deepEqual(enabled.invocation(), {
    name: "zero-risk-pro",
    args: [
      "setup",
      "--mcp-bridge",
      "--browser-host-descriptor",
      "/runtime/launcher-browser.json",
      "--zero-risk-browser-interaction",
      "--acknowledge-unofficial",
      "--zero-risk-pro",
      "--replace-codex-route",
      "--restart-service",
    ],
  });

  const disabled = hostFor(config, "manual");
  await disabled.host.setZeroRiskPro(false);
  assert.equal(disabled.invocation().args.includes("--zero-risk-default"), true);
  await assert.rejects(
    hostFor({ ...config, browserInteractionMode: "automatic" }).host.setZeroRiskPro(true),
    /only while the Zero Risk MCP Bridge is active/,
  );
});

test("DEV setup child environment removes launcher-rebound production aliases", async () => {
  const fixture = devHostFor(null);
  assert.deepEqual(fixture.host.devSetupEnvironment({
    KEEP_ME: "yes",
    WEB2HARNESS_HOME: "/dev",
    CODEX_HOME: "/dev/codex-home",
    WEB2HARNESS_DEV_HOME: "/stale-dev",
    WEB2HARNESS_LAUNCHER_DATA_DIR: "/dev/launcher",
  }), {
    KEEP_ME: "yes",
    WEB2HARNESS_DEV_HOME: path.resolve("/dev"),
  });

  let runOptions;
  fixture.host.captureSetupCheckpoint = () => [];
  fixture.host.devSetupEnvironment = () => ({ ISOLATED_DEV_ENV: "yes" });
  fixture.host.run = async (_name, _args, options) => {
    runOptions = options;
    return { code: 0, stdout: "", stderr: "" };
  };

  await RuntimeHost.prototype.runDevSetup.call(fixture.host, "dev-environment-test", [], {});
  assert.equal(runOptions.embedded, true);
  assert.deepEqual(runOptions.environment, { ISOLATED_DEV_ENV: "yes" });
});

test("DEV MCP setup reuses only DEV-home credentials and targets its distinct connector", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "web2harness-dev-mcp-host-"));
  const runtimeKeyFile = path.join(root, "runtime.key");
  fs.writeFileSync(runtimeKeyFile, "private key\n", { mode: 0o600 });
  const fixture = devHostFor({
    purpose: "dev-harness",
    mode: "mcp-bridge",
    browserHost: "launcher",
    appName: "Codex Native2",
    tunnel: {
      tunnelId: "tunnel_0123456789abcdef0123456789abcdef",
      runtimeKeyFile,
    },
  });
  try {
    await fixture.host.setupDevMcp();
    assert.deepEqual(fixture.invocation(), {
      name: "dev-mcp-setup",
      args: [
        "dev",
        "setup",
        "--mcp-bridge",
        "--browser-host-descriptor",
        "/dev/runtime/launcher-browser.json",
        "--automatic-browser-interaction",
        "--acknowledge-unofficial",
      ],
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("DEV doctor requires both the Responses daemon and optional tunnel", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "web2harness-dev-doctor-"));
  const runtimeKeyFile = path.join(root, "runtime.key");
  fs.writeFileSync(runtimeKeyFile, "private key\n", { mode: 0o600 });
  const fixture = devHostFor({
    purpose: "dev-harness",
    mode: "mcp-bridge",
    appName: "Codex Native2 DEV",
    tunnel: { runtimeKeyFile },
  });
  fixture.host.supervisor.readTunnelHealth = async () => ({
    ready: true,
    detail: "ready",
  });
  fixture.host.supervisor.ownedRuntimeReady = async () => true;
  try {
    const report = await fixture.host.devDoctor();
    assert.equal(report.ok, true);
    assert.deepEqual(report.checks.map(check => [check.id, check.status]), [
      ["dev-profile", "ok"],
      ["dev-tunnel-credentials", "ok"],
      ["dev-tunnel-runtime", "ok"],
      ["responses-listener", "ok"],
    ]);
    assert.match(report.checks.at(-1).message, /DEV Responses runtime is ready/);
    fixture.host.supervisor.ownedRuntimeReady = async () => false;
    assert.equal((await fixture.host.devDoctor()).ok, false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("production doctor parses its structured unhealthy report from exit status one", async () => {
  const fixture = hostFor(null);
  let runOptions;
  fixture.host.run = async (_name, _args, options) => {
    runOptions = options;
    return {
      code: 1,
      stdout: JSON.stringify({
        ok: false,
        mode: "mcp-bridge",
        checks: [{ id: "browser-host", status: "error", message: "busy" }],
      }),
      stderr: "",
    };
  };

  const report = await fixture.host.doctor();

  assert.equal(report.ok, false);
  assert.equal(report.checks[0].message, "busy");
  assert.deepEqual(runOptions.acceptedExitCodes, [0, 1]);
});

test("production and DEV setup entrypoints reject the opposite launcher profile", async () => {
  await assert.rejects(hostFor(null).host.setupDevCore(), /isolated DEV launcher/);
  await assert.rejects(devHostFor(null).host.setupCore(), /unavailable in the isolated DEV launcher profile/);
});

test("launcher update transaction upgrades its owned MCP Bridge runtime with saved configuration", async () => {
  const fixture = hostFor({
    mode: "mcp-bridge",
    browserHost: "launcher",
    appName: "Codex Native2",
    releaseVersion: "1.1.1",
    solAvailable: true,
    extraHighAvailable: false, proAvailable: false,
  });
  fixture.host.bridgeStatus = async () => ({ installed: true, active: true, errors: [] });

  const result = await fixture.host.upgradeManagedRuntime();

  assert.deepEqual(fixture.invocation().args, [
    "setup",
    "--mcp-bridge",
    "--browser-host-descriptor",
    "/runtime/launcher-browser.json",
    "--automatic-browser-interaction",
    "--refresh-account-capabilities",
    "--acknowledge-unofficial",
    "--restart-service",
  ]);
  assert.deepEqual(result, {
    updated: true,
    mode: "mcp-bridge",
    fromVersion: "1.1.1",
    toVersion: "1.1.3",
    connectorMigrated: false,
    stdout: "",
  });
});

test("launcher migrates the legacy connector identity even when the release version is unchanged", async () => {
  const fixture = hostFor({
    mode: "mcp-bridge",
    browserHost: "launcher",
    appName: "Codex Native",
    releaseVersion: "1.1.3",
  });
  fixture.host.bridgeStatus = async () => ({ installed: true, active: true, errors: [] });

  const result = await fixture.host.upgradeManagedRuntime();

  assert.deepEqual(fixture.invocation().args, [
    "setup",
    "--mcp-bridge",
    "--browser-host-descriptor",
    "/runtime/launcher-browser.json",
    "--automatic-browser-interaction",
    "--refresh-account-capabilities",
    "--acknowledge-unofficial",
    "--restart-service",
  ]);
  assert.equal(result.updated, true);
  assert.equal(result.connectorMigrated, true);
  assert.equal(result.fromVersion, result.toVersion);
});

test("launcher update transaction does not preserve a stale disconnected route preference", async () => {
  const fixture = hostFor({
    mode: "browser-only",
    browserHost: "launcher",
    releaseVersion: "1.1.1",
  });

  const result = await fixture.host.upgradeManagedRuntime();

  assert.equal(result.updated, true);
  assert.equal("bridgeEnabled" in result, false);
  assert.equal(fixture.invocation().args.includes("disconnect"), false);
  assert.equal(fixture.invocation().args.includes("--refresh-account-capabilities"), true);
});

test("launcher update preserves Zero Risk and never probes its account capabilities", async () => {
  const fixture = hostFor({
    mode: "mcp-bridge",
    browserHost: "launcher",
    browserInteractionMode: "manual",
    appName: "Codex Zero Risk",
    releaseVersion: "1.1.1",
  });

  assert.equal((await fixture.host.upgradeManagedRuntime()).updated, true);
  assert.equal(fixture.invocation().args.includes("--zero-risk-browser-interaction"), true);
  assert.equal(fixture.invocation().args.includes("--automatic-browser-interaction"), false);
  assert.equal(fixture.invocation().args.includes("--refresh-account-capabilities"), false);
});

test("launcher update transaction leaves current and externally owned runtimes unchanged", async () => {
  const current = hostFor({ mode: "browser-only", browserHost: "launcher", releaseVersion: "1.1.3" });
  const currentMcpBridge = hostFor({
    mode: "mcp-bridge",
    browserHost: "launcher",
    appName: "Codex Native2",
    releaseVersion: "1.1.3",
  });
  const external = hostFor({ mode: "browser-only", browserHost: "managed-chrome", releaseVersion: "1.1.1" });

  assert.deepEqual(await current.host.upgradeManagedRuntime(), { updated: false });
  assert.deepEqual(await currentMcpBridge.host.upgradeManagedRuntime(), { updated: false });
  assert.deepEqual(await external.host.upgradeManagedRuntime(), { updated: false });
  assert.equal(current.invocation(), undefined);
  assert.equal(currentMcpBridge.invocation(), undefined);
  assert.equal(external.invocation(), undefined);
});

test("MCP setup reuses valid private credentials without exposing or rewriting them", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "web2harness-saved-mcp-"));
  const keyPath = path.join(root, "tunnel-runtime.key");
  fs.writeFileSync(keyPath, "saved-private-runtime-key\n", { mode: 0o600 });
  const fixture = hostFor({
    mode: "mcp-bridge",
    appName: "Codex Native2",
    tunnel: {
      tunnelId: "tunnel_0123456789abcdef0123456789abcdef",
      runtimeKeyFile: keyPath,
    },
  });
  try {
    assert.equal(fixture.host.mcpCredentialsConfigured(), true);
    await fixture.host.setupMcp({ replace: false });
    assert.deepEqual(fixture.invocation().args, [
      "setup",
      "--mcp-bridge",
      "--browser-host-descriptor",
      "/runtime/launcher-browser.json",
      "--automatic-browser-interaction",
      "--replace-codex-route",
      "--acknowledge-unofficial",
      "--restart-service",
    ]);
    assert.equal(fixture.invocation().args.includes("--refresh-account-capabilities"), false);
    assert.equal(fixture.invocation().args.includes("--replace-codex-route"), true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("new MCP setup uses the fixed connector without a CLI name override", async () => {
  const fixture = hostFor(null);
  await fixture.host.setupMcp({
    replace: true,
    tunnelId: "tunnel_0123456789abcdef0123456789abcdef",
    runtimeKey: "new-private-runtime-key",
  });

  assert.deepEqual(fixture.invocation().args.slice(0, 5), [
    "setup",
    "--mcp-bridge",
    "--browser-host-descriptor",
    "/runtime/launcher-browser.json",
    "--automatic-browser-interaction",
  ]);
  assert.equal(fixture.invocation().args.includes("--app-name"), false);
  assert.equal(fixture.host.setupConnectorName(), CURRENT_CONNECTOR_NAME);
});

test("MCP credential replacement remains explicit and requires a complete new pair", async () => {
  const fixture = hostFor(null);
  await assert.rejects(
    Promise.resolve().then(() => fixture.host.setupMcp({ replace: true })),
    /Tunnel ID must be/,
  );
  await assert.rejects(
    Promise.resolve().then(() => fixture.host.setupMcp({
      replace: true,
      tunnelId: "tunnel_0123456789abcdef0123456789abcdef",
    })),
    /runtime key is required/,
  );
});

test("mutating launcher operations are serialized before lifecycle changes begin", async () => {
  const fixture = hostFor(null);
  fixture.host.lifecycleOperation = "mcp-setup";
  await assert.rejects(fixture.host.setupCore(), /Another launcher operation is active: mcp-setup/);
  assert.equal(fixture.invocation(), undefined);
});

function bridgeFixture({ active }) {
  const calls = [];
  let routeActive = active;
  const supervisor = {
    readConfig: () => ({ mode: "browser-only" }),
    readSetupConfig: () => ({ mode: "browser-only" }),
    startIfConfigured: async () => {
      calls.push("runtime:start");
      return { status: "ready" };
    },
    stopForSetup: async () => {
      calls.push("runtime:stop");
      return { status: "stopped" };
    },
  };
  const host = new RuntimeHost({
    app: { getPath: () => path.join(os.tmpdir(), "web2harness-bridge-test") },
    logger: { info() {}, warn() {}, error() {} },
    sourceRoot: "/source",
    browserDescriptorPath: "/runtime/launcher-browser.json",
    supervisor,
  });
  host.run = async (_name, args) => {
    const action = args.join(" ");
    calls.push(action);
    if (action === "route status") {
      return { stdout: JSON.stringify({ installed: true, active: routeActive, errors: [] }) };
    }
    if (action === "route connect") {
      routeActive = true;
      return { stdout: JSON.stringify({ changed: true, active: true }) };
    }
    if (action === "route disconnect") {
      routeActive = false;
      return { stdout: JSON.stringify({ changed: true, active: false }) };
    }
    throw new Error(`Unexpected command: ${action}`);
  };
  return { calls, host, supervisor };
}

test("launcher connects an inactive installed route", async () => {
  const fixture = bridgeFixture({ active: false });
  const result = await fixture.host.connectBridgeRoute();
  assert.equal(result.active, true);
  assert.deepEqual(fixture.calls, ["route status", "route connect", "route status"]);
});

test("launcher leaves an already connected route unchanged", async () => {
  const fixture = bridgeFixture({ active: true });
  const result = await fixture.host.connectBridgeRoute();
  assert.equal(result.active, true);
  assert.deepEqual(fixture.calls, ["route status"]);
});

test("bridge connection rejects a route command that did not reach the requested state", async () => {
  const fixture = bridgeFixture({ active: false });
  fixture.host.run = async (_name, args) => {
    const action = args.join(" ");
    fixture.calls.push(action);
    if (action === "route status") {
      return { stdout: JSON.stringify({ installed: true, active: false, errors: [] }) };
    }
    return { stdout: JSON.stringify({ changed: false, active: false }) };
  };
  await assert.rejects(fixture.host.connectBridgeRoute(), /remained disconnected/);
  assert.deepEqual(fixture.calls, ["route status", "route connect", "runtime:stop"]);
});

test("startup recovery can restore the Codex route without requiring a healthy local runtime", async () => {
  const fixture = bridgeFixture({ active: true });
  const result = await fixture.host.restoreBridgeRoute("runtime-start-fail-safe");
  assert.equal(result.active, false);
  assert.deepEqual(fixture.calls, ["route status", "route disconnect", "route status"]);
});

test("failed runtime cleanup during removal still restores the previous Codex route", async () => {
  const calls = [];
  const config = { mode: "mcp-bridge", browserHost: "launcher", releaseVersion: "1.1.2" };
  const host = new RuntimeHost({
    app: { getPath: () => path.join(os.tmpdir(), "web2harness-uninstall-fail-safe") },
    logger: { info() {}, warn() {}, error() {} },
    sourceRoot: "/source",
    browserDescriptorPath: "/runtime/launcher-browser.json",
    supervisor: {
      readConfig: () => config,
      readSetupConfig: () => config,
      stopForSetup: async () => {
        calls.push("runtime:stop");
        throw new Error("Tunnel health probe timed out after 5000ms");
      },
    },
  });
  let routeActive = true;
  host.run = async (_name, args) => {
    const action = args.join(" ");
    calls.push(action);
    if (action === "route status") {
      return { stdout: JSON.stringify({ installed: true, active: routeActive, errors: [] }) };
    }
    if (action === "route disconnect") {
      routeActive = false;
      return { stdout: JSON.stringify({ changed: true, active: false }) };
    }
    throw new Error(`Unexpected command: ${action}`);
  };

  await assert.rejects(
    host.uninstallIntegration(),
    /previous Codex route was restored, but launcher runtime cleanup did not complete/,
  );
  assert.deepEqual(calls, ["runtime:stop", "route status", "route disconnect", "route status"]);
});

test("integration removal is accepted only after a new status process observes it absent", async () => {
  const calls = [];
  const config = { mode: "browser-only", browserHost: "launcher", releaseVersion: "2.1.8" };
  const host = new RuntimeHost({
    app: { getPath: () => path.join(os.tmpdir(), "web2harness-uninstall-success") },
    logger: { info() {}, warn() {}, error() {} },
    sourceRoot: "/source",
    browserDescriptorPath: "/runtime/launcher-browser.json",
    supervisor: {
      readConfig: () => config,
      readSetupConfig: () => config,
      stopForSetup: async () => { calls.push("runtime:stop"); },
    },
  });
  host.launcherControlEnvironment = () => ({ WEB2HARNESS_LAUNCHER_CONTROL_TOKEN: "test-token" });
  host.run = async (_name, args) => {
    const action = args.join(" ");
    calls.push(action);
    if (action === "uninstall --yes --launcher-control --keep-runtime") {
      return { stdout: "uninstalled\n" };
    }
    if (action === "route status") {
      return { stdout: JSON.stringify({ installed: false, active: false, errors: [] }) };
    }
    throw new Error(`Unexpected command: ${action}`);
  };

  await host.uninstallIntegration();
  assert.deepEqual(calls, [
    "runtime:stop",
    "uninstall --yes --launcher-control --keep-runtime",
    "route status",
  ]);
});

test("integration removal rejects a command that leaves an inactive journal behind", async () => {
  const calls = [];
  const config = { mode: "browser-only", browserHost: "launcher", releaseVersion: "2.1.8" };
  const host = new RuntimeHost({
    app: { getPath: () => path.join(os.tmpdir(), "web2harness-uninstall-stale") },
    logger: { info() {}, warn() {}, error() {} },
    sourceRoot: "/source",
    browserDescriptorPath: "/runtime/launcher-browser.json",
    supervisor: {
      readConfig: () => config,
      readSetupConfig: () => config,
      stopForSetup: async () => { calls.push("runtime:stop"); },
    },
  });
  host.launcherControlEnvironment = () => ({ WEB2HARNESS_LAUNCHER_CONTROL_TOKEN: "test-token" });
  host.run = async (_name, args) => {
    const action = args.join(" ");
    calls.push(action);
    if (action === "uninstall --yes --launcher-control --keep-runtime") {
      return { stdout: "uninstalled\n" };
    }
    if (action === "route status") {
      return { stdout: JSON.stringify({ installed: true, active: false, errors: [] }) };
    }
    throw new Error(`Unexpected command: ${action}`);
  };

  await assert.rejects(
    host.uninstallIntegration(),
    /integration removal did not persist in the active config/,
  );
  assert.deepEqual(calls, [
    "runtime:stop",
    "uninstall --yes --launcher-control --keep-runtime",
    "route status",
    "route status",
  ]);
});

test("connector verification uses the current identity and rejects a legacy local runtime", () => {
  const mcpBridge = hostFor({ mode: "mcp-bridge", appName: "Codex Native2" });
  assert.equal(mcpBridge.host.mcpConnectorName(), "Codex Native2");
  assert.equal(mcpBridge.host.browserConnectorName(), "Codex Native2");
  const defaultName = hostFor(null);
  assert.equal(defaultName.host.browserConnectorName(), CURRENT_CONNECTOR_NAME);
  const legacyMcpBridge = hostFor({ mode: "mcp-bridge", appName: "Codex Native" });
  assert.equal(legacyMcpBridge.host.browserConnectorName(), "Codex Native2");
  assert.throws(
    () => legacyMcpBridge.host.mcpConnectorName(),
    /still targets legacy ChatGPT connector.*create that connector as a new ChatGPT plugin/,
  );
  const invalidMcpBridge = hostFor({ mode: "mcp-bridge", appName: "   " });
  assert.throws(() => invalidMcpBridge.host.mcpConnectorName(), /Connector name is invalid/);
  assert.throws(() => invalidMcpBridge.host.browserConnectorName(), /Connector name is invalid/);
  const browserOnly = hostFor({ mode: "browser-only", appName: "Codex Native" });
  assert.equal(browserOnly.host.browserConnectorName(), "Codex Native2");
  assert.throws(() => browserOnly.host.mcpConnectorName(), /MCP runtime is not configured/);
  const dev = devHostFor({ mode: "mcp-bridge", appName: "Codex Native2" });
  assert.equal(dev.host.browserConnectorName(), DEV_CONNECTOR_NAME);
  assert.equal(dev.host.mcpConnectorName(), DEV_CONNECTOR_NAME);
});

test("launcher-controlled CLI operations use the live descriptor token", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "web2harness-runtime-control-"));
  const descriptorPath = path.join(root, "launcher-browser.json");
  fs.writeFileSync(descriptorPath, `${JSON.stringify({
    pid: process.pid,
    control: { token: "launcher-live-control-token-0123456789abcdefghijkl" },
  })}\n`);
  const host = new RuntimeHost({
    app: { getPath: () => root },
    logger: { info() {}, warn() {}, error() {} },
    sourceRoot: "/source",
    browserDescriptorPath: descriptorPath,
    supervisor: { readConfig: () => null },
  });
  try {
    assert.deepEqual(host.launcherControlEnvironment(), {
      WEB2HARNESS_LAUNCHER_CONTROL_TOKEN: "launcher-live-control-token-0123456789abcdefghijkl",
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("failed first-time setup removes its route before restoring the unconfigured state", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "web2harness-first-setup-rollback-"));
  const coreHome = path.join(root, "core");
  const codexHome = path.join(root, "codex");
  const journalPath = path.join(coreHome, "codex", "integration-journal.json");
  const recoveryJournalPath = path.join(coreHome, "codex", "integration-journal.recovery.json");
  const setupError = new Error("synthetic setup failure");
  const configPath = path.join(root, "config.json");
  const codexConfigPath = path.join(codexHome, "config.toml");
  const codexModelsCachePath = path.join(codexHome, "models_cache.json");
  fs.mkdirSync(codexHome, { recursive: true });
  fs.writeFileSync(codexConfigPath, "original codex config\n");
  fs.writeFileSync(codexModelsCachePath, "original codex models cache\n");
  let cleared = 0;
  let stops = 0;
  const calls = [];
  const supervisor = {
    coreHome,
    configPath,
    readConfig: () => fs.existsSync(configPath) ? JSON.parse(fs.readFileSync(configPath, "utf8")) : null,
    readSetupConfig: () => fs.existsSync(configPath) ? JSON.parse(fs.readFileSync(configPath, "utf8")) : null,
    stopForSetup: async () => {
      stops += 1;
      return { status: "stopped" };
    },
    startIfConfigured: async () => ({ status: fs.existsSync(configPath) ? "ready" : "not-configured" }),
    clearState: () => { cleared += 1; },
  };
  const host = new RuntimeHost({
    app: { getPath: () => root },
    logger: { info() {}, warn() {}, error() {} },
    sourceRoot: "/source",
    browserDescriptorPath: path.join(root, "launcher-browser.json"),
    codexHome,
    supervisor,
  });
  host.run = async (_name, args) => {
    calls.push(args);
    if (args.includes("--preflight-only")) return { code: 0, stdout: "", stderr: "" };
    fs.mkdirSync(path.dirname(journalPath), { recursive: true });
    fs.writeFileSync(configPath, `${JSON.stringify({ mode: "browser-only", browserHost: "launcher" })}\n`);
    fs.writeFileSync(journalPath, "partial integration journal\n");
    fs.writeFileSync(recoveryJournalPath, "partial recovery journal\n");
    fs.writeFileSync(codexConfigPath, "partially changed codex config\n");
    fs.rmSync(codexModelsCachePath);
    throw setupError;
  };
  try {
    await assert.rejects(
      host.runSetup("core-setup", ["setup", "--browser-only"], {}),
      error => {
        assert.match(error.message, /synthetic setup failure; incomplete first-time setup was rolled back/);
        assert.equal(error.cause, setupError);
        return true;
      },
    );
    assert.deepEqual(calls.map((args) => args.join(" ")), [
      "setup --browser-only --preflight-only",
      "setup --browser-only",
    ]);
    assert.equal(fs.existsSync(configPath), false);
    assert.equal(fs.existsSync(journalPath), false);
    assert.equal(fs.existsSync(recoveryJournalPath), false);
    assert.equal(fs.readFileSync(codexConfigPath, "utf8"), "original codex config\n");
    assert.equal(fs.readFileSync(codexModelsCachePath, "utf8"), "original codex models cache\n");
    assert.equal(stops, 2);
    assert.equal(cleared, 1);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a failed setup preflight leaves the previous runtime running and untouched", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "web2harness-setup-preflight-"));
  const configPath = path.join(root, "config.json");
  const config = { mode: "browser-only", browserHost: "launcher", releaseVersion: "4.0.7" };
  fs.writeFileSync(configPath, `${JSON.stringify(config)}\n`);
  let stops = 0;
  let starts = 0;
  const host = new RuntimeHost({
    app: { getPath: () => root },
    logger: { info() {}, warn() {}, error() {} },
    sourceRoot: "/source",
    browserDescriptorPath: path.join(root, "launcher-browser.json"),
    codexHome: path.join(root, "codex"),
    supervisor: {
      configPath,
      readSetupConfig: () => config,
      readConfig: () => config,
      stopForSetup: async () => { stops += 1; },
      startIfConfigured: async () => { starts += 1; return { status: "needs-setup" }; },
    },
  });
  host.run = async (_name, args) => {
    assert.equal(args.includes("--preflight-only"), true);
    throw new Error("multi_agent_v2 in Codex [features] is unsupported");
  };
  try {
    await assert.rejects(
      host.runSetup("runtime-upgrade", ["setup", "--browser-only"], {}),
      /multi_agent_v2 in Codex \[features\] is unsupported$/,
    );
    assert.equal(stops, 0);
    assert.equal(starts, 0);
    assert.deepEqual(JSON.parse(fs.readFileSync(configPath, "utf8")), config);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("setup preflight keeps the requested setup budget before stopping the current runtime", async () => {
  const events = [];
  const host = new RuntimeHost({
    app: { getPath: () => os.tmpdir() },
    logger: { info() {}, warn() {}, error() {} },
    sourceRoot: "/source",
    browserDescriptorPath: "/runtime/launcher-browser.json",
    supervisor: {
      readSetupConfig: () => null,
      readConfig: () => null,
      stopForSetup: async () => { events.push("stop"); },
      startIfConfigured: async () => { events.push("start"); return { status: "ready" }; },
    },
  });
  host.captureSetupCheckpoint = () => [];
  host.run = async (_name, args, options) => {
    events.push(args.includes("--preflight-only") ? "preflight" : "setup");
    assert.equal(options.timeoutMs, 300_000);
    return { code: 0, stdout: "", stderr: "" };
  };
  await host.runSetup("core-setup", ["setup", "--mcp-bridge"], { timeoutMs: 300_000 });
  assert.deepEqual(events, ["preflight", "stop", "setup", "start"]);
});

test("a browser-mode commit failure restores the previous runtime inside setup", async () => {
  const previousConfig = {
    mode: "mcp-bridge",
    browserHost: "launcher",
    browserInteractionMode: "manual",
    releaseVersion: "1.1.3",
  };
  let stops = 0;
  let starts = 0;
  let checkpointRestores = 0;
  let runtimeRestores = 0;
  const host = new RuntimeHost({
    app: {
      getPath: () => path.join(os.tmpdir(), "web2harness-browser-commit-rollback"),
      getVersion: () => "1.1.3",
    },
    logger: { info() {}, warn() {}, error() {} },
    sourceRoot: "/source",
    browserDescriptorPath: "/runtime/launcher-browser.json",
    supervisor: {
      readSetupConfig: () => previousConfig,
      readConfig: () => previousConfig,
      stopForSetup: async () => { stops += 1; },
      startIfConfigured: async () => { starts += 1; return { status: "ready" }; },
    },
  });
  host.captureSetupCheckpoint = () => ({ exact: "checkpoint" });
  host.setupCheckpointChanged = () => true;
  host.restoreSetupCheckpoint = () => { checkpointRestores += 1; };
  host.restorePreviousRuntime = async () => { runtimeRestores += 1; };
  host.run = async () => ({ code: 0, stdout: "", stderr: "" });

  await assert.rejects(
    host.runSetup("browser-interaction-mode", ["setup", "--mcp-bridge"], {
      afterRuntimeReady: async () => { throw new Error("surface ownership failed"); },
    }),
    /surface ownership failed/,
  );
  assert.equal(stops, 1);
  assert.equal(starts, 1);
  assert.equal(checkpointRestores, 1);
  assert.equal(runtimeRestores, 1);
});

test("launcher delegates an existing terminal-managed installation to the migration-aware CLI", async () => {
  let config = { mode: "mcp-bridge", browserHost: "managed-chrome", releaseVersion: "0.1.16" };
  let prepared = 0;
  let launcherStops = 0;
  const coreHome = path.join(os.tmpdir(), "web2harness-runtime-host-migration-core");
  const supervisor = {
    coreHome,
    configPath: path.join(coreHome, "config.json"),
    readSetupConfig: () => config,
    readConfig: () => {
      if (config.browserHost !== "launcher") throw new Error("not launcher-owned");
      return config;
    },
    prepareExternalMigration: () => { prepared += 1; },
    stopForSetup: async () => { launcherStops += 1; },
    startIfConfigured: async () => ({ status: "ready" }),
  };
  const host = new RuntimeHost({
    app: { getPath: () => path.join(os.tmpdir(), "web2harness-runtime-host-migration") },
    logger: { info() {}, warn() {}, error() {} },
    sourceRoot: "/source",
    browserDescriptorPath: "/runtime/launcher-browser.json",
    codexHome: path.join(coreHome, "codex"),
    launchAgentsDir: path.join(coreHome, "LaunchAgents"),
    supervisor,
  });
  host.run = async (_name, args) => {
    if (args.includes("--preflight-only")) return { code: 0, stdout: "", stderr: "" };
    config = { mode: "mcp-bridge", browserHost: "launcher", releaseVersion: "0.2.0" };
    return { code: 0, stdout: "", stderr: "" };
  };

  await host.runSetup("core-setup", ["setup", "--mcp-bridge"], {});
  assert.equal(prepared, 1);
  assert.equal(launcherStops, 0);
});

test("failed terminal migration verifies the unchanged previous runtime instead of claiming recovery", async () => {
  const config = { mode: "browser-only", browserHost: "managed-chrome", releaseVersion: "0.1.16" };
  const calls = [];
  const coreHome = path.join(os.tmpdir(), "web2harness-runtime-host-migration-failure-core");
  const host = new RuntimeHost({
    app: { getPath: () => path.join(os.tmpdir(), "web2harness-runtime-host-migration-failure") },
    logger: { info() {}, warn() {}, error() {} },
    sourceRoot: "/source",
    browserDescriptorPath: "/runtime/launcher-browser.json",
    codexHome: path.join(coreHome, "codex"),
    launchAgentsDir: path.join(coreHome, "LaunchAgents"),
    supervisor: {
      coreHome,
      configPath: path.join(coreHome, "config.json"),
      readSetupConfig: () => config,
      readConfig: () => { throw new Error("not launcher-owned"); },
      prepareExternalMigration() {},
    },
  });
  host.run = async (_name, args) => {
    calls.push(args.join(" "));
    if (args.includes("--preflight-only")) return { code: 0, stdout: "", stderr: "" };
    if (args[0] === "setup") throw new Error("synthetic migration failure");
    return { code: 0, stdout: '{"ok":true}', stderr: "" };
  };

  await assert.rejects(
    host.runSetup("core-setup", ["setup", "--browser-only"], {}),
    /synthetic migration failure$/,
  );
  assert.deepEqual(calls, [
    "setup --browser-only --preflight-only",
    "setup --browser-only",
    "doctor --json",
  ]);
});

test("failed fresh-conversation setting restores every mutable setup file before restarting the previous runtime", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "web2harness-setup-checkpoint-"));
  const coreHome = path.join(root, "core");
  const codexHome = path.join(root, "codex");
  const configPath = path.join(coreHome, "config.json");
  const journalPath = path.join(coreHome, "codex", "integration-journal.json");
  const recoveryJournalPath = path.join(coreHome, "codex", "integration-journal.recovery.json");
  const keyPath = path.join(coreHome, "secrets", "tunnel-runtime.key");
  const profileDir = path.join(coreHome, "tunnel", "profiles");
  const profilePath = path.join(profileDir, "custom.yaml");
  const codexConfigPath = path.join(codexHome, "config.toml");
  const sharedDirectory = path.join(root, "shared");
  const sharedConfigPath = path.join(sharedDirectory, "config.toml");
  const codexModelsCachePath = path.join(codexHome, "models_cache.json");
  const oldConfig = {
    mode: "mcp-bridge",
    browserHost: "launcher",
    browserInteractionMode: "automatic",
    experimentalFreshConversationPerTurn: false,
    releaseVersion: "0.1.16",
    tunnel: {
      runtimeKeyFile: keyPath,
      profileDir,
      profileName: "custom",
    },
  };
  for (const file of [configPath, journalPath, recoveryJournalPath, keyPath, profilePath, codexConfigPath, codexModelsCachePath]) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
  }
  fs.writeFileSync(configPath, `${JSON.stringify(oldConfig)}\n`, { mode: 0o600 });
  fs.writeFileSync(journalPath, "old journal\n", { mode: 0o600 });
  fs.writeFileSync(recoveryJournalPath, "old recovery journal\n", { mode: 0o600 });
  fs.writeFileSync(keyPath, "old key\n", { mode: 0o600 });
  fs.writeFileSync(profilePath, "old profile\n", { mode: 0o600 });
  fs.mkdirSync(sharedDirectory, { mode: 0o750 });
  fs.writeFileSync(sharedConfigPath, "old codex config\n", { mode: 0o640 });
  fs.symlinkSync(sharedConfigPath, codexConfigPath);
  const linkTarget = fs.readlinkSync(codexConfigPath);
  const linkInode = fs.lstatSync(codexConfigPath).ino;
  const directoryMode = fs.statSync(sharedDirectory).mode & 0o777;
  const fileMode = fs.statSync(sharedConfigPath).mode & 0o777;
  fs.writeFileSync(codexModelsCachePath, "old codex models cache\n", { mode: 0o600 });

  let startAttempts = 0;
  const readConfig = () => JSON.parse(fs.readFileSync(configPath, "utf8"));
  const supervisor = {
    coreHome,
    configPath,
    readSetupConfig: readConfig,
    readConfig,
    stopForSetup: async () => ({ status: "stopped" }),
    startIfConfigured: async () => {
      startAttempts += 1;
      if (readConfig().releaseVersion !== oldConfig.releaseVersion) {
        throw new Error("synthetic updated runtime startup failure");
      }
      return { status: "ready" };
    },
  };
  const host = new RuntimeHost({
    app: { getPath: () => path.join(root, "launcher") },
    logger: { info() {}, warn() {}, error() {} },
    sourceRoot: "/source",
    browserDescriptorPath: path.join(coreHome, "runtime", "launcher-browser.json"),
    codexHome,
    supervisor,
  });
  host.run = async (_name, args) => {
    if (args.includes("--preflight-only")) return { code: 0, stdout: "", stderr: "" };
    fs.writeFileSync(configPath, `${JSON.stringify({ ...oldConfig, releaseVersion: "0.2.0", experimentalFreshConversationPerTurn: true })}\n`);
    fs.writeFileSync(journalPath, "new journal\n");
    fs.writeFileSync(recoveryJournalPath, "new recovery journal\n");
    fs.writeFileSync(keyPath, "new key\n");
    fs.writeFileSync(profilePath, "new profile\n");
    fs.writeFileSync(codexConfigPath, "new codex config\n");
    fs.rmSync(codexModelsCachePath);
    return { code: 0, stdout: "", stderr: "" };
  };

  try {
    await assert.rejects(
      host.setFreshConversationPerTurn(true),
      /synthetic updated runtime startup failure$/,
    );
    assert.equal(startAttempts, 2);
    assert.deepEqual(readConfig(), oldConfig);
    assert.equal(fs.readFileSync(journalPath, "utf8"), "old journal\n");
    assert.equal(fs.readFileSync(recoveryJournalPath, "utf8"), "old recovery journal\n");
    assert.equal(fs.readFileSync(keyPath, "utf8"), "old key\n");
    assert.equal(fs.readFileSync(profilePath, "utf8"), "old profile\n");
    assert.equal(fs.readFileSync(codexConfigPath, "utf8"), "old codex config\n");
    assert.equal(fs.lstatSync(codexConfigPath).isSymbolicLink(), true);
    assert.equal(fs.lstatSync(codexConfigPath).ino, linkInode);
    assert.equal(fs.readlinkSync(codexConfigPath), linkTarget);
    assert.equal(fs.statSync(sharedDirectory).mode & 0o777, directoryMode);
    assert.equal(fs.statSync(sharedConfigPath).mode & 0o777, fileMode);
    assert.equal(fs.readFileSync(codexModelsCachePath, "utf8"), "old codex models cache\n");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("failed terminal migration restores removed launchd ownership before verifying the old runtime", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "web2harness-terminal-checkpoint-"));
  const coreHome = path.join(root, "core");
  const codexHome = path.join(root, "codex");
  const launchAgentsDir = path.join(root, "LaunchAgents");
  const configPath = path.join(coreHome, "config.json");
  const daemonPlist = path.join(launchAgentsDir, "io.github.web2harness.daemon.plist");
  const tunnelPlist = path.join(launchAgentsDir, "io.github.web2harness.tunnel.plist");
  const oldConfig = {
    mode: "mcp-bridge",
    browserHost: "managed-chrome",
    releaseVersion: "0.1.16",
  };
  for (const file of [configPath, daemonPlist, tunnelPlist]) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
  }
  fs.writeFileSync(configPath, `${JSON.stringify(oldConfig)}\n`, { mode: 0o600 });
  fs.writeFileSync(daemonPlist, "old daemon plist\n", { mode: 0o600 });
  fs.writeFileSync(tunnelPlist, "old tunnel plist\n", { mode: 0o600 });

  let startAttempts = 0;
  const calls = [];
  const readConfig = () => JSON.parse(fs.readFileSync(configPath, "utf8"));
  const supervisor = {
    coreHome,
    configPath,
    readSetupConfig: readConfig,
    readConfig: () => {
      const config = readConfig();
      if (config.browserHost !== "launcher") throw new Error("not launcher-owned");
      return config;
    },
    prepareExternalMigration() {},
    startIfConfigured: async () => {
      startAttempts += 1;
      throw new Error("synthetic launcher startup failure");
    },
  };
  const host = new RuntimeHost({
    app: { getPath: () => path.join(root, "launcher") },
    logger: { info() {}, warn() {}, error() {} },
    sourceRoot: "/source",
    browserDescriptorPath: path.join(coreHome, "runtime", "launcher-browser.json"),
    codexHome,
    launchAgentsDir,
    platform: "darwin",
    supervisor,
  });
  host.run = async (_name, args) => {
    calls.push(args.join(" "));
    if (args.includes("--preflight-only")) return { code: 0, stdout: "", stderr: "" };
    if (args[0] === "setup") {
      fs.writeFileSync(configPath, `${JSON.stringify({ ...oldConfig, browserHost: "launcher", releaseVersion: "0.2.0" })}\n`);
      fs.rmSync(daemonPlist);
      fs.rmSync(tunnelPlist);
    }
    return { code: 0, stdout: args[0] === "doctor" ? '{"ok":true}' : "", stderr: "" };
  };

  try {
    await assert.rejects(
      host.runSetup("core-setup", ["setup", "--mcp-bridge"], {}),
      /synthetic launcher startup failure$/,
    );
    assert.equal(startAttempts, 1);
    assert.deepEqual(readConfig(), oldConfig);
    assert.equal(fs.readFileSync(daemonPlist, "utf8"), "old daemon plist\n");
    assert.equal(fs.readFileSync(tunnelPlist, "utf8"), "old tunnel plist\n");
    assert.deepEqual(calls, [
      "setup --mcp-bridge --preflight-only",
      "setup --mcp-bridge",
      "service install",
      "tunnel start",
      "doctor --json",
    ]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("macOS passkey capture uses an isolated launcher-controlled transfer", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "web2harness-passkey-runtime-"));
  const chrome = path.join(root, "Google Chrome");
  fs.writeFileSync(chrome, "#!/bin/sh\nexit 0\n", { mode: 0o700 });
  const host = new RuntimeHost({
    app: { getPath: () => root, isPackaged: false },
    logger: { info() {}, warn() {}, error() {} },
    sourceRoot: "/source",
    browserDescriptorPath: path.join(root, "launcher-browser.json"),
    platform: "darwin",
    supervisor: {
      readConfig: () => ({ chromeExecutablePath: chrome }),
      readSetupConfig: () => ({ chromeExecutablePath: chrome }),
    },
  });
  if (process.platform === "win32") {
    host.passkeyChromeExecutable = () => chrome;
  }
  host.launcherControlEnvironment = () => ({ WEB2HARNESS_LAUNCHER_CONTROL_TOKEN: "token" });
  let invocation;
  host.run = async (name, args, options) => {
    invocation = { name, args, options };
    const statePath = args[args.indexOf("--storage-state") + 1];
    fs.writeFileSync(statePath, `${JSON.stringify({ cookies: [], origins: [] })}\n`, { mode: 0o600 });
    fs.writeFileSync(`${statePath}.verified.json`, `${JSON.stringify({
      version: 1,
      captureComplete: true,
      source: "isolated-normal-browser-profile",
      capturedAt: new Date().toISOString(),
    })}\n`, { mode: 0o600 });
    return { code: 0, stdout: "", stderr: "" };
  };
  try {
    const transfer = await host.capturePasskeyLogin();
    assert.deepEqual(transfer.storageState, { cookies: [], origins: [] });
    assert.equal(invocation.name, "passkey-login");
    assert.deepEqual(invocation.args.slice(0, 4), ["login", "--launcher-control", "--chrome", chrome]);
    assert.equal(invocation.options.embedded, true);
    assert.equal(invocation.options.controlStdin, true);
    assert.equal(invocation.options.timeoutMs, undefined);
    assert.equal(invocation.options.stageTimeouts, true);
    const transferRoot = path.dirname(invocation.args[invocation.args.indexOf("--storage-state") + 1]);
    assert.equal(fs.existsSync(transferRoot), true);
    await transfer.cleanup();
    assert.equal(fs.existsSync(transferRoot), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("passkey Continue is delivered only to the active owned login child", async () => {
  const fixture = hostFor(null).host;
  let written = "";
  fixture.active = "passkey-login";
  fixture.activeChild = {
    exitCode: null,
    signalCode: null,
    stdin: {
      writable: true,
      write(value, callback) {
        written += value;
        callback();
      },
    },
  };
  assert.equal(await fixture.continuePasskeyLogin(), true);
  assert.deepEqual(JSON.parse(written), { version: 1, type: "passkey-login-continue" });
  assert.throws(() => fixture.continuePasskeyLogin(), /No passkey sign-in is waiting/);
});

test("passkey sign-in is rejected outside macOS even if IPC is invoked directly", () => {
  const fixture = hostFor(null).host;
  fixture.platform = "win32";
  assert.throws(() => fixture.passkeyChromeExecutable(), /supported only on macOS/);
});

test("skill file experiment uses the setup transaction in production and DEV, and rejects manual mode", async () => {
  const production = hostFor({ mode: "mcp-bridge", browserInteractionMode: "automatic" });
  assert.equal((await production.host.setSkillAttachments(true)).enabled, true);
  assert.equal(production.invocation().args.includes("--skill-attachments"), true);
  assert.equal(production.invocation().args.includes("--restart-service"), true);
  const dev = devHostFor({ mode: "mcp-bridge", browserInteractionMode: "automatic" });
  assert.equal((await dev.host.setSkillAttachments(false)).enabled, false);
  assert.equal(dev.invocation().args.includes("--inline-skills"), true);
  assert.equal(dev.invocation().args.includes("--replace-codex-route"), false);
  const manual = hostFor({ mode: "mcp-bridge", browserInteractionMode: "manual" }, "manual");
  await assert.rejects(() => manual.host.setSkillAttachments(true), /Zero Risk/);
  assert.equal(manual.invocation(), undefined);
});


test("fresh-conversation preference uses production and DEV setup without forcing mode or other preferences", async () => {
  for (const makeHost of [hostFor, devHostFor]) {
    for (const mode of ["browser-only", "mcp-bridge"]) {
      const existing = { mode, browserInteractionMode: "automatic", autoApproveToolCalls: true,
        experimentalFreshConversationPerTurn: false, experimentalSkillAttachments: true };
      const fixture = makeHost(existing);
      for (const enabled of [true, false]) {
        assert.equal((await fixture.host.setFreshConversationPerTurn(enabled)).enabled, enabled);
        const { name, args } = fixture.invocation();
        assert.equal(name, "fresh-conversation-per-turn");
        assert.deepEqual(args.slice(0, makeHost === devHostFor ? 2 : 1), makeHost === devHostFor ? ["dev", "setup"] : ["setup"]);
        assert.equal(args.includes(`--${mode}`), true);
        assert.equal(args.includes(enabled ? "--fresh-conversation" : "--retained-conversation"), true);
        assert.equal(args.includes(enabled ? "--retained-conversation" : "--fresh-conversation"), false);
        assert.equal(args.includes("--auto-approve-tool-calls"), true);
        assert.equal(args.includes("--restart-service"), makeHost === hostFor);
        assert.equal(args.includes("--replace-codex-route"), makeHost === hostFor);
        assert.equal(existing.experimentalFreshConversationPerTurn, false, "setter must delegate persistence to setup");
        assert.equal(existing.experimentalSkillAttachments, true);
      }
    }
    for (const config of [null, { mode: "mcp-bridge", browserInteractionMode: "manual" }]) {
      const fixture = makeHost(config);
      await assert.rejects(() => fixture.host.setFreshConversationPerTurn(true), /Initialize|Zero Risk/);
      await assert.rejects(() => fixture.host.setFreshConversationPerTurn(false), /Initialize|Zero Risk/);
      assert.equal(fixture.invocation(), undefined);
    }
    for (const interaction of ["automatic", "manual"]) {
      const saved = makeHost({ mode: "mcp-bridge", browserInteractionMode: interaction }, interaction);
      for (const enabled of [true, false]) {
        await saved.host.setUseSavedChats(enabled);
        assert.equal(saved.invocation().args.includes(enabled ? "--saved-chats" : "--temporary-chats"), true);
        assert.equal(saved.invocation().args.includes("--mcp-bridge"), true);
        assert.equal(saved.invocation().args.includes("--fresh-conversation"), false);
      }
      await assert.rejects(() => saved.host.setUseSavedChats("true"), /boolean/);
    }
    const fixture = makeHost({ mode: "browser-only", browserInteractionMode: "automatic" });
    await assert.rejects(() => fixture.host.setFreshConversationPerTurn("true"), /boolean/);
    assert.equal(fixture.invocation(), undefined);
  }
});

test("DEV doctor never probes legacy Responses port and rejects missing MCP Bridge credentials", async () => {
  const fixture = devHostFor({ purpose: "dev-harness", mode: "mcp-bridge", port: 17841 });
  let probes = 0;
  fixture.host.supervisor.ownedRuntimeReady = async () => { probes += 1; return true; };
  const report = await fixture.host.devDoctor();
  assert.equal(probes, 0);
  assert.equal(report.ok, false);
  assert.equal(report.checks.find(check => check.id === "dev-tunnel-credentials").status, "error");
  assert.equal(report.checks.find(check => check.id === "responses-listener").status, "error");
});


test("tool-mode switch uses profile-specific setup and rejects unsupported transitions", async () => {
  for (const create of [hostFor, devHostFor]) {
    const fixture = create({ mode: "mcp-bridge", browserHost: "launcher", browserInteractionMode: "automatic" });
    const result = await fixture.host.setToolMode("native-tools");
    assert.equal(result.changed, true);
    assert.ok(fixture.invocation().args.includes("--native-tools"));
    assert.equal(fixture.invocation().args.includes("--restart-service"), create === hostFor);
    assert.equal(fixture.invocation().args.includes("--replace-codex-route"), create === hostFor);
    if (create === devHostFor) assert.deepEqual(fixture.invocation().args.slice(0, 2), ["dev", "setup"]);
    const manual = create({ mode: "mcp-bridge", browserHost: "launcher", browserInteractionMode: "manual" });
    await assert.rejects(manual.host.setToolMode("native-tools"), /automatic browser interaction/);
    assert.equal(manual.invocation(), undefined);
    const fresh = create(null);
    await assert.rejects(fresh.host.setToolMode("native-tools"), /Install the Codex integration/);
    const native = create({ mode: "native-tools", browserHost: "launcher" });
    assert.equal((await native.host.setToolMode("native-tools")).changed, false);
    await assert.rejects(native.host.setToolMode("mcp-bridge"), /credentials/);
    await assert.rejects(native.host.setToolMode("other"), /Tool mode/);
    assert.equal(native.invocation(), undefined);
  }
});

test("MCP Bridge can reuse an inactive automatic profile without reentering secrets", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-tool-mode-"));
  const key = path.join(root, "runtime.key");
  fs.writeFileSync(key, "fixture-key");
  try {
    for (const create of [hostFor, devHostFor]) {
      const fixture = create({ mode: "native-tools", browserHost: "launcher", browserInteractionMode: "automatic",
        automaticTunnel: { tunnelId: "tunnel_0123456789abcdef0123456789abcdef", runtimeKeyFile: key } });
      assert.equal(fixture.host.mcpCredentialsConfigured("automatic"), true);
      assert.equal(fixture.host.mcpCredentialsConfigured("manual"), false);
      await fixture.host.setToolMode("mcp-bridge");
      assert.ok(fixture.invocation().args.includes("--mcp-bridge"));
      assert.equal(fixture.invocation().args.includes("--runtime-key-file"), false);
    }
  } finally { fs.rmSync(key); fs.rmdirSync(root); }
});

test("explicit manual-to-native selection commits tool and interaction modes in one setup transaction", async () => {
  for (const create of [hostFor, devHostFor]) {
    const fixture=create({mode:'mcp-bridge',browserHost:'launcher',browserInteractionMode:'manual'});
    let committed=0;
    const result=await fixture.host.setToolMode('native-tools','automatic',async()=>{committed++});
    assert.equal(result.changed,true);assert.equal(committed,1);
    assert.ok(fixture.invocation().args.includes('--native-tools'));
    assert.ok(fixture.invocation().args.includes('--automatic-browser-interaction'));
    assert.ok(fixture.invocation().args.includes('--refresh-account-capabilities'));
    assert.equal(fixture.invocation().args.includes('--zero-risk-browser-interaction'),false);
  }
});


test("context budget is explicit, disabled with transport, and transaction failures propagate", async () => {
  const config = { mode: "native-tools", experimentalContextFiles: true, experimentalContextTripleBudget: true };
  const fixture = devHostFor(config);
  const disabled = await fixture.host.setContextFiles(false);
  assert.equal(disabled.experimentalContextTripleBudget, false);
  assert.equal(disabled.budgetChanged, true);
  assert.equal(fixture.invocation().args.includes("--standard-context-budget"), false, "a linked budget reset is not an explicit budget choice");
  const standard = devHostFor({ mode: "native-tools", experimentalContextFiles: true });
  const triple = await standard.host.setContextTripleBudget(true);
  assert.equal(triple.budgetChanged, true);
  assert.ok(standard.invocation().args.includes("--context-triple-budget"));
  assert.equal(standard.invocation().args.includes("--context-files"), false, "changing budget does not mark the file default as a user choice");
  const enabled = await devHostFor({ mode: "native-tools" }).host.setContextFiles(true);
  assert.equal(enabled.budgetChanged, false);
  assert.equal(enabled.experimentalContextTripleBudget, false);
  await assert.rejects(devHostFor({ mode: "native-tools" }).host.setContextTripleBudget(true), /context file fallback/);
  await assert.rejects(devHostFor({ mode: "mcp-bridge", browserInteractionMode: "manual" }, "manual").host.setContextFiles(true), /Zero Risk/);
  fixture.host.runDevSetup = async () => { throw new Error("fixture setup failure"); };
  await assert.rejects(fixture.host.setContextTripleBudget(false), /fixture setup failure/);
  assert.equal(config.experimentalContextTripleBudget, true);
});

test("the three context budgets map to their setup flags; the triple toggle leaves a web-safe budget alone", async () => {
  for (const [budget, flag] of [["web", "--web-context-budget"], ["standard", "--standard-context-budget"], ["triple", "--context-triple-budget"], [true, "--context-triple-budget"], [false, "--standard-context-budget"]]) {
    const fixture = devHostFor({ mode: "native-tools", experimentalContextFiles: true, contextBudget: "web" });
    await fixture.host.setContextBudget(budget);
    assert.ok(fixture.invocation().args.includes(flag), String(budget));
  }
  await assert.rejects(devHostFor({ mode: "native-tools", experimentalContextFiles: true }).host.setContextBudget("double"), /Invalid context budget/);
  const web = devHostFor({ mode: "native-tools", experimentalContextFiles: true, contextBudget: "web" });
  const result = await web.host.setContextTripleBudget(false);
  assert.equal(result.budgetChanged, false);
  assert.equal(web.invocation().args.some(arg => /context-budget/.test(arg)), false);
});
